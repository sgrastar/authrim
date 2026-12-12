import type { DatabaseSync } from 'node:sqlite';
import {
  buildLookupShardRegistryGenerationKey,
  buildLookupShardRegistrySnapshotKey,
  verifyLookupShardRegistry,
} from '@authrim/ar-lib-core';
import { exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LookupRegistryPublisher } from '../lookup-registry-publisher';
import type { ControlEnv } from '../types';
import { controlDatabase, d1Over } from './support/sqlite-d1';

describe('LookupRegistryPublisher', () => {
  let database: DatabaseSync;
  let privateJwk: JWK;
  let publicJwk: JWK;
  let now: number;
  let values: Map<string, string>;
  let writes: string[];
  let failGenerationWrite: boolean;
  let adoptGenerationWrite: boolean;

  beforeAll(async () => {
    const pair = await generateKeyPair('EdDSA', { extractable: true });
    privateJwk = { ...(await exportJWK(pair.privateKey)), kid: 'registry-key-a', alg: 'EdDSA' };
    publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'registry-key-a', alg: 'EdDSA' };
  });

  beforeEach(() => {
    now = 1_800_000_000;
    values = new Map();
    writes = [];
    failGenerationWrite = false;
    adoptGenerationWrite = false;
    database = controlDatabase({ foreignKeys: true });
    database.exec(
      `INSERT INTO control_environments (
         environment_id, environment_name, issuer, lifecycle_state, resource_policy_json,
         created_at, updated_at
       ) VALUES (
         'test', 'test', 'urn:authrim:control:test', 'active',
         '{"max_concurrent_provisioning":2,"max_ready_spares":2,"max_d1_resources":10,"daily_d1_create_budget":10,"target_account_count":100000}',
         1, 1
       );
       INSERT INTO control_operations (
         operation_id, environment_id, operation_kind, idempotency_key, status,
         requested_by_type, attempt_count, created_at, completed_at, updated_at
       ) VALUES (
         'seed-operation', 'test', 'provision_shard', 'seed-lookup', 'succeeded',
         'setup', 1, 1, 1, 1
       );
       INSERT INTO control_resources (
         resource_id, environment_id, resource_class, resource_kind, logical_id,
         deterministic_name, ownership_fingerprint, provisioning_state,
         origin_operation_id, desired_spec_json, provider_create_state,
         provider_resource_id, provider_identity_checkpointed_at, created_at, updated_at
       ) VALUES (
         'lookup-resource-1', 'test', 'managed', 'd1', 'lookup-1', 'lookup-1',
         'lookup-fingerprint-1', 'ready', 'seed-operation', '{}', 'identified',
         'lookup-database-1', 1, 1, 1
       );
       INSERT INTO control_lookup_shards (
         lookup_shard_id, environment_id, residency_policy_id, residency_partition,
         lookup_capacity_domain_id, binding_ref, desired_resource_id, status,
         created_at, updated_at
       ) VALUES (
         'lookup-1', 'test', 'builtin:residency:default', 'global',
         'lookup:builtin:residency:default:global', 'LOOKUP_DB_1', 'lookup-resource-1',
         'active', 1, 1
       );
       WITH RECURSIVE buckets(bucket) AS (
         SELECT 0 UNION ALL SELECT bucket + 1 FROM buckets WHERE bucket < 4095
       )
       INSERT INTO control_lookup_bucket_assignments (
         environment_id, virtual_bucket, lookup_shard_id, assignment_generation,
         state, updated_at
       ) SELECT 'test', bucket, 'lookup-1', 1, 'active', 1 FROM buckets;`
    );
  });

  afterEach(() => database.close());

  function env(): ControlEnv {
    return {
      CONTROL_DB: d1Over(database),
      TENANT_RUNTIME_REGISTRY: {
        get: async (key: string) => values.get(key) ?? null,
        put: vi.fn(async (key: string, value: string) => {
          writes.push(key);
          if (failGenerationWrite && key.endsWith(':generation')) {
            failGenerationWrite = false;
            throw new Error('simulated_kv_response_loss');
          }
          values.set(key, value);
          if (adoptGenerationWrite && key.endsWith(':generation')) {
            adoptGenerationWrite = false;
            database.exec(
              `UPDATE control_registry_publications
                  SET status = 'active'
                WHERE publication_kind = 'lookup_registry' AND status = 'publishing'`
            );
          }
        }),
      } as unknown as KVNamespace,
      RUNTIME_REGISTRY_SIGNING_JWK_SLOT_A: JSON.stringify(privateJwk),
      RUNTIME_REGISTRY_SIGNING_ACTIVE_SLOT: 'A',
      TENANT_RUNTIME_REGISTRY_SIGNING_KEY_ID: 'registry-key-a',
    } as unknown as ControlEnv;
  }

  it('publishes one compressed full-range snapshot before its generation pointer', async () => {
    const result = await new LookupRegistryPublisher(env(), () => now).publishEnvironment('test');

    expect(result).toEqual({ environmentId: 'test', generation: 1, status: 'published' });
    expect(writes).toEqual([
      buildLookupShardRegistrySnapshotKey('test'),
      buildLookupShardRegistryGenerationKey('test'),
    ]);
    const token = values.get(buildLookupShardRegistrySnapshotKey('test'));
    if (!token) throw new Error('missing_test_snapshot');
    await expect(
      verifyLookupShardRegistry({
        token,
        environmentId: 'test',
        publicJwks: { keys: [publicJwk] },
        now,
      })
    ).resolves.toMatchObject({
      generation: 1,
      ranges: [
        {
          startBucket: 0,
          endBucket: 4095,
          assignmentGeneration: 1,
          lookupShardId: 'lookup-1',
          bindingRef: 'LOOKUP_DB_1',
        },
      ],
    });
  });

  it('does not republish an unchanged snapshot outside the refresh window', async () => {
    const publisher = new LookupRegistryPublisher(env(), () => now);
    await publisher.publishEnvironment('test');
    writes = [];

    await expect(publisher.publishEnvironment('test')).resolves.toEqual({
      environmentId: 'test',
      generation: 1,
      status: 'unchanged',
    });
    expect(writes).toEqual([]);
  });

  it('republishes an active Control record when either KV value is missing', async () => {
    const publisher = new LookupRegistryPublisher(env(), () => now);
    await publisher.publishEnvironment('test');
    values.delete(buildLookupShardRegistrySnapshotKey('test'));
    writes = [];

    await expect(publisher.publishEnvironment('test')).resolves.toEqual({
      environmentId: 'test',
      generation: 1,
      status: 'resumed',
    });
    expect(writes).toEqual([
      buildLookupShardRegistrySnapshotKey('test'),
      buildLookupShardRegistryGenerationKey('test'),
    ]);
  });

  it('resumes the exact prepared JWS after a generation-pointer write failure', async () => {
    const workerEnv = env();
    const publisher = new LookupRegistryPublisher(workerEnv, () => now);
    failGenerationWrite = true;

    await expect(publisher.publishEnvironment('test')).rejects.toThrow(
      'simulated_kv_response_loss'
    );
    const preparedToken = database
      .prepare(
        `SELECT snapshot_jws FROM control_registry_publications
          WHERE publication_kind = 'lookup_registry'`
      )
      .get() as { snapshot_jws: string };
    expect(
      database
        .prepare(
          `SELECT status FROM control_registry_publications
            WHERE publication_kind = 'lookup_registry'`
        )
        .get()
    ).toEqual({ status: 'publishing' });

    await expect(publisher.publishEnvironment('test')).resolves.toEqual({
      environmentId: 'test',
      generation: 1,
      status: 'resumed',
    });
    expect(values.get(buildLookupShardRegistrySnapshotKey('test'))).toBe(
      preparedToken.snapshot_jws
    );
    expect(
      database
        .prepare(
          `SELECT status FROM control_registry_publications
            WHERE publication_kind = 'lookup_registry'`
        )
        .get()
    ).toEqual({ status: 'active' });
  });

  it('refreshes an expiring unchanged mapping with a new publication generation', async () => {
    const publisher = new LookupRegistryPublisher(env(), () => now);
    await publisher.publishEnvironment('test');
    now += 1201;

    await expect(publisher.publishEnvironment('test')).resolves.toEqual({
      environmentId: 'test',
      generation: 2,
      status: 'published',
    });
    expect(values.get(buildLookupShardRegistryGenerationKey('test'))).toBe('2');
  });

  it('replaces an expiring prepared publication instead of resending a stale generation', async () => {
    const publisher = new LookupRegistryPublisher(env(), () => now);
    failGenerationWrite = true;
    await expect(publisher.publishEnvironment('test')).rejects.toThrow(
      'simulated_kv_response_loss'
    );
    now += 1201;

    await expect(publisher.publishEnvironment('test')).resolves.toEqual({
      environmentId: 'test',
      generation: 2,
      status: 'published',
    });
    expect(values.get(buildLookupShardRegistryGenerationKey('test'))).toBe('2');
  });

  it('adopts an identical publication completed by an overlapping invocation', async () => {
    adoptGenerationWrite = true;

    await expect(
      new LookupRegistryPublisher(env(), () => now).publishEnvironment('test')
    ).resolves.toEqual({ environmentId: 'test', generation: 1, status: 'published' });
    expect(
      database
        .prepare(
          `SELECT status FROM control_registry_publications
            WHERE publication_kind = 'lookup_registry'`
        )
        .get()
    ).toEqual({ status: 'active' });
  });

  it('uses only the configured active private-key slot', async () => {
    const workerEnv = env();
    workerEnv.RUNTIME_REGISTRY_SIGNING_JWK_SLOT_A = '{not-json';
    workerEnv.RUNTIME_REGISTRY_SIGNING_JWK_SLOT_B = JSON.stringify(privateJwk);
    workerEnv.RUNTIME_REGISTRY_SIGNING_ACTIVE_SLOT = 'B';

    await expect(
      new LookupRegistryPublisher(workerEnv, () => now).publishEnvironment('test')
    ).resolves.toMatchObject({ generation: 1, status: 'published' });
  });

  it('rejects an active key ID mismatch before writing KV', async () => {
    const workerEnv = env();
    workerEnv.TENANT_RUNTIME_REGISTRY_SIGNING_KEY_ID = 'different-key';

    await expect(
      new LookupRegistryPublisher(workerEnv, () => now).publishEnvironment('test')
    ).rejects.toThrow('lookup_registry_signing_key_id_mismatch');
    expect(writes).toEqual([]);
  });

  it('fails closed without writing KV when bucket coverage is incomplete', async () => {
    database.exec(`DELETE FROM control_lookup_bucket_assignments WHERE virtual_bucket = 4095`);
    const workerEnv = env();

    await expect(
      new LookupRegistryPublisher(workerEnv, () => now).publishEnvironment('test')
    ).rejects.toThrow('lookup_registry_assignment_coverage_incomplete');
    expect(writes).toEqual([]);
    expect(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM control_registry_publications
            WHERE publication_kind = 'lookup_registry'`
        )
        .get()
    ).toEqual({ count: 0 });
  });

  it('defers scheduled publication until every bucket resolves to an active shard', async () => {
    database.exec(`UPDATE control_lookup_shards SET status = 'provisioning'`);
    const publisher = new LookupRegistryPublisher(env(), () => now);

    await expect(publisher.reconcile()).resolves.toEqual([]);
    expect(writes).toEqual([]);
    expect(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM control_registry_publications
            WHERE publication_kind = 'lookup_registry'`
        )
        .get()
    ).toEqual({ count: 0 });

    await expect(publisher.publishEnvironment('test')).rejects.toThrow(
      'lookup_registry_assignment_coverage_incomplete'
    );
  });
});
