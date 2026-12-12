import { resolve } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { D1BootstrapHandoffRepository, type BootstrapHandoff } from '../bootstrap-handoff';

type SqlValue = string | number | null | Uint8Array;
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

class BoundStatement {
  constructor(
    private readonly statement: StatementSync,
    private readonly values: SqlValue[]
  ) {}

  async all<T>() {
    return { success: true, results: this.statement.all(...this.values) as T[], meta: {} };
  }

  executeRun() {
    const result = this.statement.run(...this.values);
    return { success: true, results: [], meta: { changes: Number(result.changes) } };
  }
}

class PreparedStatement {
  constructor(private readonly statement: StatementSync) {}

  bind(...values: unknown[]): BoundStatement {
    return new BoundStatement(
      this.statement,
      values.map((value) => {
        if (
          typeof value === 'string' ||
          typeof value === 'number' ||
          value === null ||
          value instanceof Uint8Array
        ) {
          return value;
        }
        throw new Error('unsupported_test_sqlite_value');
      })
    );
  }
}

function d1(database: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      return new PreparedStatement(database.prepare(sql));
    },
    async batch(statements: unknown[]) {
      database.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map((statement) => {
          if (!(statement instanceof BoundStatement)) throw new Error('invalid_test_statement');
          return statement.executeRun();
        });
        database.exec('COMMIT');
        return results;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
}

const handoff: BootstrapHandoff = {
  environmentId: 'test',
  environmentName: 'test',
  ownershipFingerprint: 'a'.repeat(64),
  releaseManifestDigest: 'b'.repeat(64),
  observedDeploymentId: 'deployment-control',
  observedVersionId: 'version-control',
};

describe('D1BootstrapHandoffRepository', () => {
  let database: DatabaseSync;
  let repository: D1BootstrapHandoffRepository;

  beforeEach(() => {
    database = new DatabaseSync(':memory:');
    database.exec('PRAGMA foreign_keys = ON');
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/control/d1'))) {
      database.exec(sql);
    }
    const handoffJson = JSON.stringify({
      ownershipFingerprint: 'a'.repeat(64),
      releaseManifestDigest: 'b'.repeat(64),
      observedDeploymentId: 'deployment-control',
      observedVersionId: 'version-control',
      verificationErrorCode: null,
      verifiedAt: null,
      acceptedAt: null,
      updatedAt: 1,
    });
    const serviceEvidenceJson = JSON.stringify({
      'test-ar-control': {
        expectedDeploymentId: 'deployment-control',
        expectedVersionId: 'version-control',
        expectedSettingsDigest: '3'.repeat(64),
        observedDeploymentId: null,
        observedVersionId: null,
        observedSettingsDigest: null,
        state: 'pending',
        verificationErrorCode: null,
        observedAt: null,
        updatedAt: 1,
      },
      'test-ar-management': {
        expectedDeploymentId: 'deployment-management',
        expectedVersionId: 'version-management',
        expectedSettingsDigest: '4'.repeat(64),
        observedDeploymentId: null,
        observedVersionId: null,
        observedSettingsDigest: null,
        state: 'pending',
        verificationErrorCode: null,
        observedAt: null,
        updatedAt: 1,
      },
    });
    database
      .prepare(
        `INSERT INTO control_environments (
           environment_id, environment_name, issuer, lifecycle_state,
           bootstrap_handoff_state, bootstrap_handoff_json, bootstrap_service_evidence_json,
           created_at, updated_at
         ) VALUES (
           'test', 'test', 'urn:authrim:control:test', 'creating',
           'pending_verification', ?, ?, 1, 1
         )`
      )
      .run(handoffJson, serviceEvidenceJson);
    database.exec(
      `INSERT INTO control_operations (
         operation_id, environment_id, operation_kind, idempotency_key, status,
         requested_by_type, attempt_count, created_at, completed_at, updated_at
       ) VALUES (
         'inventory-op', 'test', 'register_worker_inventory', 'inventory-v1', 'succeeded',
         'setup', 1, 1, 1, 1
       );
       INSERT INTO control_service_inventory (
         environment_id, record_kind, inventory_key, service_name, package_name,
         deployment_target, capability_manifest_digest, source_manifest_path,
         source_manifest_hash, generated_artifact_hash, source_kind, source_reference,
         requires_tenant_core_default, requires_lookup, status,
         operation_id, actor_id, created_at, updated_at
       ) VALUES
         ('test', 'service', 'test-ar-control', 'test-ar-control', '@authrim/ar-control',
          'test-ar-control', '${'c'.repeat(64)}', 'ar-control.json', '${'d'.repeat(64)}',
          '${'e'.repeat(64)}', 'core_manifest', 'ar-control.json', 0, 0, 'active',
          'inventory-op', 'setup', 1, 1),
         ('test', 'service', 'test-ar-management', 'test-ar-management', '@authrim/ar-management',
          'test-ar-management', '${'f'.repeat(64)}', 'ar-management.json', '${'1'.repeat(64)}',
          '${'2'.repeat(64)}', 'core_manifest', 'ar-management.json', 1, 1, 'active',
          'inventory-op', 'setup', 1, 1);`
    );
    repository = new D1BootstrapHandoffRepository(d1(database));
  });

  afterEach(() => database.close());

  it('reads exact active inventory evidence and atomically accepts the handoff', async () => {
    await expect(repository.listPending(5)).resolves.toEqual([handoff]);
    await expect(repository.listWorkers('test')).resolves.toEqual([
      {
        workerScriptName: 'test-ar-control',
        expectedDeploymentId: 'deployment-control',
        expectedVersionId: 'version-control',
        expectedSettingsDigest: '3'.repeat(64),
        observedSettingsDigest: null,
        observedAt: null,
        verificationState: 'pending',
        requiredDataRoles: [],
      },
      {
        workerScriptName: 'test-ar-management',
        expectedDeploymentId: 'deployment-management',
        expectedVersionId: 'version-management',
        expectedSettingsDigest: '4'.repeat(64),
        observedSettingsDigest: null,
        observedAt: null,
        verificationState: 'pending',
        requiredDataRoles: ['lookup', 'tenant_core/default'],
      },
    ]);

    await repository.accept(
      handoff,
      [
        { workerScriptName: 'test-ar-control', settingsDigest: '3'.repeat(64) },
        { workerScriptName: 'test-ar-management', settingsDigest: '4'.repeat(64) },
      ],
      100
    );
    const envRow = database
      .prepare(
        `SELECT bootstrap_handoff_state, lifecycle_state,
                bootstrap_handoff_json, bootstrap_service_evidence_json
           FROM control_environments WHERE environment_id = 'test'`
      )
      .get() as {
      bootstrap_handoff_state: string;
      lifecycle_state: string;
      bootstrap_handoff_json: string;
      bootstrap_service_evidence_json: string;
    };
    const parsedHandoff = JSON.parse(envRow.bootstrap_handoff_json) as Record<string, unknown>;
    const parsedEvidence = JSON.parse(envRow.bootstrap_service_evidence_json) as Record<
      string,
      Record<string, unknown>
    >;
    expect({
      state: envRow.bootstrap_handoff_state,
      lifecycle_state: envRow.lifecycle_state,
      verified_at: parsedHandoff.verifiedAt,
      accepted_at: parsedHandoff.acceptedAt,
    }).toEqual({
      state: 'accepted',
      lifecycle_state: 'active',
      verified_at: 100,
      accepted_at: 100,
    });
    expect(
      Object.values(parsedEvidence).filter(
        (entry) =>
          entry.state === 'verified' &&
          entry.observedSettingsDigest === entry.expectedSettingsDigest
      )
    ).toHaveLength(2);
  });

  it('persists partial Worker observations without accepting the handoff', async () => {
    await repository.recordWorkerObservations(
      handoff,
      [{ workerScriptName: 'test-ar-control', settingsDigest: '3'.repeat(64) }],
      50
    );

    const envRow = database
      .prepare(
        `SELECT bootstrap_handoff_state, bootstrap_service_evidence_json
           FROM control_environments WHERE environment_id = 'test'`
      )
      .get() as { bootstrap_handoff_state: string; bootstrap_service_evidence_json: string };
    const parsedEvidence = JSON.parse(envRow.bootstrap_service_evidence_json) as Record<
      string,
      Record<string, unknown>
    >;
    expect({
      state: parsedEvidence['test-ar-control']?.state,
      observed_settings_digest: parsedEvidence['test-ar-control']?.observedSettingsDigest,
      observed_at: parsedEvidence['test-ar-control']?.observedAt,
    }).toEqual({
      state: 'verified',
      observed_settings_digest: '3'.repeat(64),
      observed_at: 50,
    });
    expect(envRow.bootstrap_handoff_state).toBe('pending_verification');
  });

  it('reads the exact active core-d1, pii-d1, and lookup-d1 release streams', async () => {
    database.exec(
      `INSERT INTO control_migration_release_catalog (
         environment_id, stream_id, release_id, manifest_digest, manifest_object_key,
         state, registered_by_operation_id, registered_at, activated_at
       ) VALUES
         ('test', 'core-d1', 'release-v1', '${'b'.repeat(64)}',
          'releases/release-v1/${'b'.repeat(64)}/manifest.json',
          'active', 'inventory-op', 1, 1),
         ('test', 'pii-d1', 'release-v1', '${'b'.repeat(64)}',
          'releases/release-v1/${'b'.repeat(64)}/manifest.json',
          'active', 'inventory-op', 1, 1),
         ('test', 'lookup-d1', 'release-v1', '${'b'.repeat(64)}',
          'releases/release-v1/${'b'.repeat(64)}/manifest.json',
          'active', 'inventory-op', 1, 1);`
    );

    await expect(repository.listPinnedReleaseStreams('test', 'b'.repeat(64))).resolves.toEqual([
      {
        streamId: 'core-d1',
        releaseId: 'release-v1',
        manifestDigest: 'b'.repeat(64),
        state: 'active',
      },
      {
        streamId: 'lookup-d1',
        releaseId: 'release-v1',
        manifestDigest: 'b'.repeat(64),
        state: 'active',
      },
      {
        streamId: 'pii-d1',
        releaseId: 'release-v1',
        manifestDigest: 'b'.repeat(64),
        state: 'active',
      },
    ]);
  });

  it('projects platform Lookup and shared-pool bootstrap ownership metadata', async () => {
    const manifestDigest = 'b'.repeat(64);
    const checksum = '5'.repeat(64);
    const lookupSpec = JSON.stringify({
      bootstrap: true,
      bootstrap_role: 'lookup',
      data_role: 'lookup',
      migration_stream_id: 'lookup-d1',
      release_id: 'release-v1',
      manifest_digest: manifestDigest,
      migration_files: [{ path: '001_lookup.sql', checksum }],
    });
    const tenantSpec = JSON.stringify({
      bootstrap: true,
      bootstrap_role: 'tenant_core/default',
      data_role: 'tenant_core/default',
      allocation_scope: 'shared_pool',
      migration_stream_id: 'core-d1',
      release_id: 'release-v1',
      manifest_digest: manifestDigest,
      migration_files: [{ path: '001_core.sql', checksum }],
    });
    database.exec(
      `UPDATE control_environments
          SET resource_policy_json = '${JSON.stringify({
            maxConcurrentProvisioning: 2,
            maxReadySpares: 2,
            maxDbResources: 1000,
            dailyDbCreateBudget: 20,
            targetAccountCount: 100000,
          })}'
        WHERE environment_id = 'test';
       INSERT INTO control_operations (
         operation_id, environment_id, operation_kind, idempotency_key, status,
         requested_by_type, attempt_count, release_id, release_stream_id,
         release_manifest_digest, release_pinned_at, release_pins_json,
         created_at, completed_at, updated_at
       ) VALUES (
         'bootstrap-op', 'test', 'provision_shard', 'bootstrap:default:v1', 'succeeded',
         'setup', 1, 'release-v1', 'core-d1', '${manifestDigest}', 1,
         '${JSON.stringify([
           {
             streamId: 'core-d1',
             releaseId: 'release-v1',
             manifestDigest,
             pinnedAt: 1,
           },
         ])}',
         1, 1, 1
       );
       INSERT INTO control_migration_release_catalog (
         environment_id, stream_id, release_id, manifest_digest, manifest_object_key,
         state, registered_by_operation_id, registered_at, activated_at
       ) VALUES (
         'test', 'core-d1', 'release-v1', '${manifestDigest}',
         'releases/release-v1/${manifestDigest}/manifest.json',
         'active', 'inventory-op', 1, 1
       );
       INSERT INTO control_resources (
         resource_id, environment_id, resource_class, resource_kind, logical_id,
         resource_scope, tenant_id, deterministic_name, ownership_fingerprint,
         desired_state, provisioning_state, origin_operation_id, observed_resource_id,
         desired_spec_json, provider_create_state, provider_resource_id, provider_name,
         provider_identity_checkpointed_at, observed_state, observed_spec_json, observed_at,
         migration_operation_id, migration_stream_id, migration_release_id,
         migration_manifest_digest, migration_state, migration_expected_file_count,
         migration_applied_file_count, migration_last_filename, migration_completed_at,
         created_at, updated_at
       ) VALUES
         ('lookup-resource', 'test', 'managed', 'd1', 'lookup-default', 'platform', NULL,
          'authrim-test-lookup', '${'6'.repeat(64)}', 'present', 'ready', 'inventory-op',
          'lookup-observed', '${lookupSpec.replaceAll("'", "''")}', 'identified',
          'lookup-db-id', 'authrim-test-lookup', 1, 'present', '{}', 1,
          NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, 1, 1),
         ('tenant-resource', 'test', 'managed', 'd1', 'tenant-default', 'platform', NULL,
          'authrim-test-tenant-default', '${'7'.repeat(64)}', 'present', 'ready',
          'bootstrap-op', 'tenant-observed', '${tenantSpec.replaceAll("'", "''")}', 'identified',
          'tenant-db-id', 'authrim-test-tenant-default', 1, 'present', '{}', 1,
          'bootstrap-op', 'core-d1', 'release-v1', '${manifestDigest}', 'ready',
          1, 1, '001_core.sql', 1, 1, 1);
       INSERT INTO control_lookup_shards (
         lookup_shard_id, environment_id, residency_policy_id, residency_partition,
         lookup_capacity_domain_id, binding_ref, desired_resource_id, status,
         created_at, updated_at
       ) VALUES (
         'lookup-shard', 'test', 'builtin:residency:default', 'default',
         'lookup:builtin:residency:default:default', 'LOOKUP_DB', 'lookup-resource',
         'ready', 1, 1
       );
       INSERT INTO control_residency_partitions (
         environment_id, residency_policy_id, residency_partition, status, created_at, updated_at
       ) VALUES ('test', 'builtin:residency:default', 'default', 'active', 1, 1);
       INSERT INTO control_tenant_shards (
         shard_id, environment_id, data_role, residency_policy_id, residency_partition,
         generation, logical_shard_id, binding_ref, desired_resource_id,
         read_replication_mode, observed_replication_state, status,
         isolation_mode, owner_tenant_id, capacity_initialized,
         target_account_count, allocated_account_count, health_status, allocation_status,
         created_at, updated_at
       ) VALUES (
         'tenant-shard', 'test', 'tenant_core/default', 'builtin:residency:default', 'default',
         1, 'tenant-default', 'TDB_DEFAULT_BOOTSTRAP_CORE', 'tenant-resource',
         'disabled', 'disabled', 'active', 'shared_pool', NULL, 1,
         100000, 0, 'healthy', 'open', 1, 1
       );
       INSERT INTO control_tenant_shard_assignments (
         environment_id, tenant_id, record_kind, data_role, residency_policy_id,
         residency_partition, shard_id, assignment_generation, state, isolation_policy,
         source_operation_id, idempotency_key,
         created_at, activated_at, updated_at
       ) VALUES
         ('test', 'default', 'placement_policy', '__policy__', 'builtin:residency:default',
          'default', '__policy__', 1, 'active', 'shared_pool', 'bootstrap-op',
          'bootstrap:placement:default:v1', 1, 1, 1),
         ('test', 'default', 'shard_assignment', 'tenant_core/default',
          'builtin:residency:default', 'default', 'tenant-shard', 1, 'active', NULL,
          'bootstrap-op', NULL, 1, 1, 1);`
    );

    const resources = await repository.listResources('test');

    expect(resources).toHaveLength(2);
    expect(resources.find((resource) => resource.role === 'lookup')).toMatchObject({
      providerDatabaseId: 'lookup-db-id',
      desiredResourceScope: 'platform',
      desiredTenantId: null,
      allocationScope: null,
      ownerTenantId: null,
      assignmentCount: 0,
      placementIsolationPolicy: null,
    });
    expect(resources.find((resource) => resource.role === 'tenant_core/default')).toMatchObject({
      providerDatabaseId: 'tenant-db-id',
      desiredResourceScope: 'platform',
      desiredTenantId: null,
      allocationScope: 'shared_pool',
      ownerTenantId: null,
      assignmentCount: 1,
      assignmentTenantId: 'default',
      assignmentState: 'active',
      placementIsolationPolicy: 'shared_pool',
      placementPolicyState: 'active',
      shardStatus: 'active',
      capacityHealthStatus: 'healthy',
    });
  });

  it('rejects incomplete observations and freezes expectations after acceptance', async () => {
    await expect(
      repository.accept(
        handoff,
        [{ workerScriptName: 'test-ar-control', settingsDigest: '3'.repeat(64) }],
        100
      )
    ).rejects.toThrow('control_bootstrap_accept_conflict');
    expect(
      database
        .prepare(
          'SELECT bootstrap_handoff_state AS state FROM control_environments WHERE environment_id = ?'
        )
        .get('test')
    ).toEqual({ state: 'pending_verification' });
    await repository.accept(
      handoff,
      [
        { workerScriptName: 'test-ar-control', settingsDigest: '3'.repeat(64) },
        { workerScriptName: 'test-ar-management', settingsDigest: '4'.repeat(64) },
      ],
      101
    );
    await expect(
      repository.recordWorkerObservations(
        handoff,
        [{ workerScriptName: 'test-ar-control', settingsDigest: '3'.repeat(64) }],
        102
      )
    ).rejects.toThrow('control_bootstrap_not_ready');
    await repository.block(handoff, 'control_bootstrap_worker_binding_mismatch', 103);
    expect(
      database
        .prepare(
          'SELECT bootstrap_handoff_state AS state FROM control_environments WHERE environment_id = ?'
        )
        .get('test')
    ).toEqual({ state: 'accepted' });
  });

  it('records only a stable redacted error code when verification blocks', async () => {
    await repository.block(handoff, 'control_bootstrap_worker_binding_mismatch', 200);
    const blockedRow = database
      .prepare(
        `SELECT bootstrap_handoff_state, bootstrap_handoff_json
           FROM control_environments
          WHERE environment_id = 'test'`
      )
      .get() as { bootstrap_handoff_state: string; bootstrap_handoff_json: string };
    const blockedJson = JSON.parse(blockedRow.bootstrap_handoff_json) as Record<string, unknown>;
    expect({
      state: blockedRow.bootstrap_handoff_state,
      verification_error_code: blockedJson.verificationErrorCode,
    }).toEqual({
      state: 'blocked',
      verification_error_code: 'control_bootstrap_worker_binding_mismatch',
    });
    const audit = database
      .prepare(
        `SELECT redacted_payload_json FROM control_audit_events
          WHERE event_type = 'control.bootstrap_handoff.blocked'`
      )
      .get() as { redacted_payload_json: string };
    expect(JSON.parse(audit.redacted_payload_json)).toEqual({
      error_code: 'control_bootstrap_worker_binding_mismatch',
    });
    await expect(repository.block(handoff, 'Bearer secret', 201)).rejects.toThrow(
      'control_bootstrap_error_code_invalid'
    );
  });
});
