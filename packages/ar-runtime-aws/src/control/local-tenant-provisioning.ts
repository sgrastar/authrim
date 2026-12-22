import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  sign,
  type KeyObject,
} from 'node:crypto';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import {
  deriveControlRegionShardAllowedRegions,
  type ControlServiceBinding,
  type ControlTenantDefaultRouteAllocation,
  type ControlTenantIsolationPolicy,
  type ControlTenantPlacementPolicy,
  type ControlTenantRegionShardPolicy,
  type ControlTenantShardCapacityResult,
  type ControlTenantShardCapacityTarget,
} from '@authrim/ar-lib-core/services/control-plane/control-plane-contracts';
import {
  readTenantRuntimeConfigKv,
  tenantRuntimeConfigKvWriteStatement,
} from '@authrim/ar-lib-core/services/tenant-runtime-bootstrap';
import { AWS_ACCOUNT_CORE_STORE, AWS_ACCOUNT_PII_STORE } from '../admin/admin-account-stores';

const TENANT_ID = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const SIGNER_KEY_ID = 'aws-local-runtime-registry-v1';
const PLACEMENT_KV_PREFIX = 'aws_tenant_placement:';
const ALLOCATION_KV_SCOPE = 'default';
const ALLOCATION_KV_PREFIX = 'aws_tenant_route_allocation:';
// RFC 8410 Ed25519 PKCS#8 DER header preceding a 32-byte private key seed.
const ED25519_PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

export type AwsSingleStoreTenantProvisioning = Required<
  Pick<
    ControlServiceBinding,
    | 'registerTenantPlacementPolicy'
    | 'activateTenantPlacementPolicy'
    | 'getTenantPlacementPolicy'
    | 'ensureTenantShardCapacity'
    | 'reserveTenantDefaultRoute'
    | 'commitTenantDefaultRoute'
    | 'releaseTenantDefaultRoute'
    | 'getTenantProvisioningRouteTargets'
    | 'getTenantProvisioningRegionShardPolicy'
    | 'getTenantRegionShardPolicy'
    | 'getRuntimeRegistrySignerMetadata'
    | 'signRuntimeRegistryPayload'
  >
>;

export interface AwsLocalRuntimeRegistryKeys {
  verifyingPublicJwkJson: string;
  privateKey: KeyObject;
}

function keysFromPrivateKey(privateKey: KeyObject): AwsLocalRuntimeRegistryKeys {
  const publicKey = createPublicKey(privateKey);
  const exported = publicKey.export({ format: 'jwk' });
  const publicJwk = {
    kty: exported.kty,
    crv: exported.crv,
    x: exported.x,
    kid: SIGNER_KEY_ID,
    alg: 'EdDSA',
    use: 'sig',
  };
  return {
    verifyingPublicJwkJson: JSON.stringify(publicJwk),
    privateKey,
  };
}

export function createAwsLocalRuntimeRegistryKeys(): AwsLocalRuntimeRegistryKeys {
  const { privateKey } = generateKeyPairSync('ed25519');
  return keysFromPrivateKey(privateKey);
}

/**
 * Derive a deterministic Ed25519 keypair from the deployment's secret and environment identifier so
 * every Lambda instance signs and verifies runtime registry snapshots with the same key across cold
 * starts and retries.
 */
export function deriveAwsLocalRuntimeRegistryKeys(
  secret: string,
  environmentId: string
): AwsLocalRuntimeRegistryKeys {
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new Error('aws_tenant_provisioning_secret_invalid');
  }
  const seed = new Uint8Array(
    hkdfSync('sha256', secret, environmentId, 'authrim-aws-local-runtime-registry-ed25519-v1', 32)
  );
  const pkcs8 = new Uint8Array(ED25519_PKCS8_PREFIX.length + seed.length);
  pkcs8.set(ED25519_PKCS8_PREFIX, 0);
  pkcs8.set(seed, ED25519_PKCS8_PREFIX.length);
  const privateKey = createPrivateKey({
    key: pkcs8 as unknown as Parameters<typeof createPrivateKey>[0] extends { key: infer K }
      ? K
      : never,
    format: 'der',
    type: 'pkcs8',
  });
  return keysFromPrivateKey(privateKey);
}

const UTF8 = new TextEncoder();

function base64Url(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? UTF8.encode(input) : input;
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

function assertValidTenantId(tenantId: string): void {
  if (!TENANT_ID.test(tenantId)) throw new Error('aws_tenant_provisioning_tenant_invalid');
}

export function createAwsSingleStoreTenantProvisioning(input: {
  environmentId: string;
  /** Deployment secret for deterministic cross-instance signer keys and allocation tokens. */
  secret?: string;
  /** Admin database adapter for durable cross-instance placement and route-allocation persistence. */
  adminDb?: DatabaseAdapter;
  registryKeys?: AwsLocalRuntimeRegistryKeys;
  nowSeconds?: () => number;
}): {
  control: AwsSingleStoreTenantProvisioning;
  verifyingPublicJwkJson: string;
} {
  const keys =
    input.registryKeys ??
    (input.secret
      ? deriveAwsLocalRuntimeRegistryKeys(input.secret, input.environmentId)
      : createAwsLocalRuntimeRegistryKeys());
  const nowSeconds = input.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const placements = new Map<string, ControlTenantPlacementPolicy>();
  const allocations = new Map<
    string,
    {
      tenantId: string;
      residencyPolicyId: string;
      residencyPartition: string;
      state: 'reserved' | 'committed' | 'released';
    }
  >();

  async function saveDurableDoc(
    tenantId: string,
    key: string,
    value: Record<string, unknown>
  ): Promise<void> {
    if (!input.adminDb) return;
    const nowMs = nowSeconds() * 1000;
    const existing = await readTenantRuntimeConfigKv(input.adminDb, tenantId, key);
    const stmt = tenantRuntimeConfigKvWriteStatement({
      tenantId,
      key,
      value,
      now: nowMs,
      expectedVersion: existing?.version ?? null,
    });
    await input.adminDb.batch([stmt], { retry: false });
  }

  async function loadPlacement(
    tenantId: string,
    fallbackIsolation: ControlTenantIsolationPolicy = 'shared_pool'
  ): Promise<ControlTenantPlacementPolicy> {
    if (input.adminDb) {
      const row = await readTenantRuntimeConfigKv(
        input.adminDb,
        tenantId,
        `${PLACEMENT_KV_PREFIX}${tenantId}`
      );
      if (row?.value && typeof row.value.tenantId === 'string') {
        const stored = row.value as unknown as ControlTenantPlacementPolicy;
        placements.set(tenantId, stored);
        return stored;
      }
    }
    const existing = placements.get(tenantId);
    if (existing) return existing;
    const now = nowSeconds();
    return {
      tenantId,
      isolationPolicy: fallbackIsolation,
      policyGeneration: 1,
      state: 'active',
      pendingIsolationPolicy: null,
      pendingPolicyGeneration: null,
      migrationOperationId: null,
      sourceOperationId: `aws-placement:${input.environmentId}:${tenantId}`,
      createdAt: now,
      updatedAt: now,
    };
  }

  function encodeAllocationId(
    tenantId: string,
    residencyPolicyId: string,
    residencyPartition: string
  ): string {
    const digest = createHash('sha256')
      .update(`${input.environmentId}\0${tenantId}\0${residencyPolicyId}\0${residencyPartition}`)
      .digest('hex')
      .slice(0, 32);
    return `aws-route-${digest}`;
  }

  async function loadAllocation(allocationId: string): Promise<{
    tenantId: string;
    residencyPolicyId: string;
    residencyPartition: string;
    state: 'reserved' | 'committed' | 'released';
  } | null> {
    if (!/^aws-route-[0-9a-f]{32}$/u.test(allocationId)) return null;
    if (input.adminDb) {
      const row = await readTenantRuntimeConfigKv(
        input.adminDb,
        ALLOCATION_KV_SCOPE,
        `${ALLOCATION_KV_PREFIX}${allocationId}`
      );
      if (
        row?.value &&
        typeof row.value.tenantId === 'string' &&
        TENANT_ID.test(row.value.tenantId) &&
        typeof row.value.residencyPolicyId === 'string' &&
        typeof row.value.residencyPartition === 'string' &&
        (row.value.state === 'reserved' ||
          row.value.state === 'committed' ||
          row.value.state === 'released')
      ) {
        const rawState = row.value.state;
        const state: 'reserved' | 'committed' | 'released' =
          rawState === 'committed'
            ? 'committed'
            : rawState === 'released'
              ? 'released'
              : 'reserved';
        const record = {
          tenantId: row.value.tenantId,
          residencyPolicyId: row.value.residencyPolicyId,
          residencyPartition: row.value.residencyPartition,
          state,
        };
        allocations.set(allocationId, record);
        return record;
      }
    }
    return allocations.get(allocationId) ?? null;
  }

  function targetFor(params: {
    tenantId: string;
    dataRole: ControlTenantShardCapacityTarget['dataRole'];
    residencyPolicyId: string;
    residencyPartition: string;
    isolationPolicy: ControlTenantIsolationPolicy;
  }): ControlTenantShardCapacityTarget {
    const store = params.dataRole === 'tenant_pii' ? AWS_ACCOUNT_PII_STORE : AWS_ACCOUNT_CORE_STORE;
    return {
      shardId: store.shardId,
      dataRole: params.dataRole,
      residencyPolicyId: params.residencyPolicyId,
      residencyPartition: params.residencyPartition,
      routeGeneration: store.routeGeneration,
      bindingRef: store.bindingRef,
      databaseId: `${input.environmentId}:${store.bindingRef.toLowerCase()}`,
      databaseName: `${input.environmentId}-${store.bindingRef.toLowerCase()}`,
      allocationScope: params.isolationPolicy,
      ownerTenantId: params.isolationPolicy === 'tenant_exclusive' ? params.tenantId : null,
      assignmentGeneration: 1,
    };
  }

  function regionPolicyFor(params: {
    tenantId: string;
    residencyPolicyId: string;
    residencyPartition: string;
  }): ControlTenantRegionShardPolicy {
    assertValidTenantId(params.tenantId);
    return {
      tenantId: params.tenantId,
      residencyPolicyId: params.residencyPolicyId,
      residencyPartition: params.residencyPartition,
      policyGeneration: 1,
      allowedRegions: deriveControlRegionShardAllowedRegions({
        jurisdiction: null,
        locationHint: null,
      }),
      jurisdiction: null,
      locationHint: null,
    };
  }

  async function buildRouteAllocation(
    allocationId: string,
    record: {
      tenantId: string;
      residencyPolicyId: string;
      residencyPartition: string;
      state: 'reserved' | 'committed' | 'released';
    }
  ): Promise<ControlTenantDefaultRouteAllocation> {
    const placement = await loadPlacement(record.tenantId);
    const target = targetFor({
      tenantId: record.tenantId,
      dataRole: 'tenant_core/default',
      residencyPolicyId: record.residencyPolicyId,
      residencyPartition: record.residencyPartition,
      isolationPolicy: placement.isolationPolicy,
    }) as ControlTenantShardCapacityTarget & { dataRole: 'tenant_core/default' };
    return {
      allocationId,
      tenantId: record.tenantId,
      state: record.state,
      target,
    };
  }

  const protectedHeaderSegment = base64Url(
    JSON.stringify({
      alg: 'EdDSA',
      kid: SIGNER_KEY_ID,
      typ: 'authrim-runtime-registry+jws',
    })
  );

  return {
    verifyingPublicJwkJson: keys.verifyingPublicJwkJson,
    control: {
      async registerTenantPlacementPolicy(request) {
        assertValidTenantId(request.tenantId);
        const now = nowSeconds();
        const current =
          placements.get(request.tenantId) ??
          (input.adminDb
            ? await loadPlacement(request.tenantId, request.isolationPolicy).catch(() => undefined)
            : undefined);
        const hasPersisted =
          current !== undefined &&
          (placements.has(request.tenantId) ||
            current.sourceOperationId !==
              `aws-placement:${input.environmentId}:${request.tenantId}`);
        const policy: ControlTenantPlacementPolicy =
          hasPersisted && current
            ? {
                ...current,
                isolationPolicy: request.isolationPolicy,
                sourceOperationId: request.sourceOperationId,
                updatedAt: now,
              }
            : {
                tenantId: request.tenantId,
                isolationPolicy: request.isolationPolicy,
                policyGeneration: 1,
                state: 'provisioning',
                pendingIsolationPolicy: null,
                pendingPolicyGeneration: null,
                migrationOperationId: null,
                sourceOperationId: request.sourceOperationId,
                createdAt: now,
                updatedAt: now,
              };
        placements.set(request.tenantId, policy);
        await saveDurableDoc(
          request.tenantId,
          `${PLACEMENT_KV_PREFIX}${request.tenantId}`,
          policy as unknown as Record<string, unknown>
        );
        return { ...policy };
      },
      async activateTenantPlacementPolicy(request) {
        assertValidTenantId(request.tenantId);
        const current = await loadPlacement(request.tenantId);
        const next: ControlTenantPlacementPolicy = {
          ...current,
          state: 'active',
          sourceOperationId: request.sourceOperationId,
          updatedAt: nowSeconds(),
        };
        placements.set(request.tenantId, next);
        await saveDurableDoc(
          request.tenantId,
          `${PLACEMENT_KV_PREFIX}${request.tenantId}`,
          next as unknown as Record<string, unknown>
        );
        return { ...next };
      },
      async getTenantPlacementPolicy(tenantId) {
        assertValidTenantId(tenantId);
        return { ...(await loadPlacement(tenantId)) };
      },
      async ensureTenantShardCapacity(request): Promise<ControlTenantShardCapacityResult> {
        assertValidTenantId(request.tenantId);
        const placement = await loadPlacement(request.tenantId);
        if (placement.isolationPolicy !== 'shared_pool') {
          return {
            state: 'blocked',
            target: null,
            reasonCode: 'control_isolation_policy_unsupported',
            operation: null,
          };
        }
        return {
          state: 'ready',
          target: targetFor({
            tenantId: request.tenantId,
            dataRole: request.dataRole,
            residencyPolicyId: request.residencyPolicyId,
            residencyPartition: request.residencyPartition,
            isolationPolicy: placement.isolationPolicy,
          }),
          operation: null,
        };
      },
      async reserveTenantDefaultRoute(request) {
        assertValidTenantId(request.tenantId);
        const allocationId = encodeAllocationId(
          request.tenantId,
          request.residencyPolicyId,
          request.residencyPartition
        );
        const current =
          allocations.get(allocationId) ??
          (input.adminDb ? await loadAllocation(allocationId) : null);
        const next = {
          tenantId: request.tenantId,
          residencyPolicyId: request.residencyPolicyId,
          residencyPartition: request.residencyPartition,
          state: current?.state === 'committed' ? ('committed' as const) : ('reserved' as const),
        };
        allocations.set(allocationId, next);
        await saveDurableDoc(ALLOCATION_KV_SCOPE, `${ALLOCATION_KV_PREFIX}${allocationId}`, next);
        return buildRouteAllocation(allocationId, next);
      },
      async commitTenantDefaultRoute(request) {
        const current = await loadAllocation(request.allocationId);
        if (!current) throw new Error('aws_tenant_default_route_allocation_missing');
        const next = { ...current, state: 'committed' as const };
        allocations.set(request.allocationId, next);
        await saveDurableDoc(
          ALLOCATION_KV_SCOPE,
          `${ALLOCATION_KV_PREFIX}${request.allocationId}`,
          next
        );
        return buildRouteAllocation(request.allocationId, next);
      },
      async releaseTenantDefaultRoute(request) {
        const current = await loadAllocation(request.allocationId);
        if (!current) throw new Error('aws_tenant_default_route_allocation_missing');
        const next = { ...current, state: 'released' as const };
        allocations.set(request.allocationId, next);
        await saveDurableDoc(
          ALLOCATION_KV_SCOPE,
          `${ALLOCATION_KV_PREFIX}${request.allocationId}`,
          next
        );
        return buildRouteAllocation(request.allocationId, next);
      },
      async getTenantProvisioningRouteTargets(params) {
        assertValidTenantId(params.tenantId);
        const placement = await loadPlacement(params.tenantId);
        const roles: ControlTenantShardCapacityTarget['dataRole'][] = [
          'tenant_core/default',
          'tenant_core/users',
          'tenant_pii',
        ];
        return roles.map((dataRole) =>
          targetFor({
            tenantId: params.tenantId,
            dataRole,
            residencyPolicyId: params.residencyPolicyId,
            residencyPartition: params.residencyPartition,
            isolationPolicy: placement.isolationPolicy,
          })
        );
      },
      async getTenantProvisioningRegionShardPolicy(params) {
        return regionPolicyFor(params);
      },
      async getTenantRegionShardPolicy(params) {
        return regionPolicyFor({
          tenantId: params.tenantId,
          residencyPolicyId: 'builtin:residency:default',
          residencyPartition: 'default',
        });
      },
      async getRuntimeRegistrySignerMetadata() {
        return {
          keyId: SIGNER_KEY_ID,
          algorithm: 'EdDSA',
          type: 'authrim-runtime-registry+jws',
        };
      },
      async signRuntimeRegistryPayload(params) {
        const payloadSegment = base64Url(params.payload);
        const signingInput = `${protectedHeaderSegment}.${payloadSegment}`;
        const signatureBytes = sign(null, UTF8.encode(signingInput), keys.privateKey);
        const signatureSegment = base64Url(
          new Uint8Array(
            signatureBytes.buffer,
            signatureBytes.byteOffset,
            signatureBytes.byteLength
          )
        );
        return {
          keyId: SIGNER_KEY_ID,
          algorithm: 'EdDSA',
          type: 'authrim-runtime-registry+jws',
          compactJws: `${signingInput}.${signatureSegment}`,
        };
      },
    },
  };
}
