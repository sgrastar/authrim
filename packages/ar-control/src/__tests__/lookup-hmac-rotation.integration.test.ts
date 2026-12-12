import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LOOKUP_HMAC_DUAL_WRITE_MIN_SECONDS,
  LookupHmacKeyStateService,
} from '../lookup-hmac-key-state';
import { LOOKUP_HMAC_VERIFICATION_COMPONENTS } from '../lookup-hmac-candidate-verifier';
import {
  KEY_A,
  KEY_B,
  hmacD1,
  hmacDatabase,
  insertAuthoritativeShards,
} from './support/lookup-hmac-fixtures';

describe('Lookup HMAC rotation state machine', () => {
  let database: DatabaseSync;
  let now: number;
  let service: LookupHmacKeyStateService;

  beforeEach(async () => {
    now = 100;
    database = hmacDatabase();
    service = new LookupHmacKeyStateService(hmacD1(database), () => now);
    await service.initialize('test', { current: KEY_A });
  });

  afterEach(() => database.close());

  function recordCandidateVerification(operationId: string): void {
    const statement = database.prepare(
      `INSERT INTO control_operation_targets (
         operation_id, target_kind, target_key, environment_id, service_name,
         secondary_key, status, attempt_count, last_error_code, payload_json,
         created_at, updated_at
       ) VALUES (?, 'hmac_candidate_verification', ?, 'test', ?, 'distribution', 'succeeded', 1, NULL, ?, ?, ?)`
    );
    for (const component of LOOKUP_HMAC_VERIFICATION_COMPONENTS) {
      statement.run(
        operationId,
        `distribution:test-${component}`,
        `test-${component}`,
        JSON.stringify({
          currentKeyGeneration: 1,
          candidateKeyGeneration: 2,
          currentDigest: 'c'.repeat(64),
          candidateDigest: 'd'.repeat(64),
          observedStateRevision: null,
          verifiedAt: now,
        }),
        now,
        now
      );
    }
  }

  function recordGenerationObservation(operationId: string): void {
    const statement = database.prepare(
      `INSERT INTO control_operation_targets (
         operation_id, target_kind, target_key, environment_id, service_name,
         secondary_key, status, attempt_count, last_error_code, payload_json,
         created_at, updated_at
       ) VALUES (?, 'hmac_candidate_verification', ?, 'test', ?, 'generation', 'succeeded', 1, NULL, ?, ?, ?)`
    );
    for (const component of LOOKUP_HMAC_VERIFICATION_COMPONENTS) {
      statement.run(
        operationId,
        `generation:test-${component}`,
        `test-${component}`,
        JSON.stringify({
          currentKeyGeneration: 1,
          candidateKeyGeneration: 2,
          currentDigest: null,
          candidateDigest: null,
          observedStateRevision: 2,
          verifiedAt: now,
        }),
        now,
        now
      );
    }
  }

  it('blocks starting a rotation while tenant disaster recovery is active', async () => {
    database.exec(
      `INSERT INTO control_operations (
         operation_id, environment_id, operation_kind, idempotency_key, status,
         requested_by_type, attempt_count, created_at, updated_at
       ) VALUES ('dr-1', 'test', 'tenant_disaster_recovery', 'dr-1', 'running', 'admin', 1, 1, 1);
       INSERT INTO control_disaster_recovery_operations (
         operation_id, environment_id, tenant_id, isolation_policy, disaster_reason,
         restore_reference, pinned_release_id, pinned_core_manifest_digest,
         pinned_pii_manifest_digest, previous_route_generation, recovery_route_generation,
         state, created_at, updated_at
       ) VALUES (
         'dr-1', 'test', 'tenant-a', 'tenant_exclusive', 'region_loss', 'backup-ref-1',
         '0.4.0', '${'a'.repeat(64)}', '${'b'.repeat(64)}', 1, 2, 'fencing', 1, 1
       );`
    );

    await expect(
      service.start('test', {
        candidate: KEY_B,
        idempotencyKey: 'blocked-by-dr',
        ownerId: 'setup-owner',
      })
    ).rejects.toThrow('control_tenant_dr_lookup_topology_locked');
  });

  it('does not activate before every expected Worker has consistent candidate evidence', async () => {
    const started = await service.start('test', {
      candidate: KEY_B,
      idempotencyKey: 'rotation-evidence-gate',
      ownerId: 'setup-owner',
    });
    await expect(
      service.activate('test', {
        operationId: started.operationId,
        ownerId: 'setup-owner',
        fencingToken: 1,
      })
    ).rejects.toThrow('lookup_hmac_candidate_verification_incomplete');
    await expect(service.get('test')).resolves.toMatchObject({
      rotationState: 'stable',
      current: KEY_A,
      previous: null,
    });
  });

  it.each(['ar-saml', 'ar-bridge', 'ar-vc'])(
    'blocks activation when only %s verification is missing',
    async (component) => {
      const started = await service.start('test', {
        candidate: KEY_B,
        idempotencyKey: `missing-${component}`,
        ownerId: 'setup-owner',
      });
      recordCandidateVerification(started.operationId);
      database
        .prepare(
          `DELETE FROM control_operation_targets
            WHERE target_kind = 'hmac_candidate_verification'
              AND service_name = ?`
        )
        .run(`test-${component}`);
      await expect(
        service.activate('test', {
          operationId: started.operationId,
          ownerId: 'setup-owner',
          fencingToken: 1,
        })
      ).rejects.toThrow('lookup_hmac_candidate_verification_incomplete');
      await expect(service.get('test')).resolves.toMatchObject({
        rotationState: 'stable',
        current: KEY_A,
        previous: null,
      });
    }
  );

  it('moves from distribution through dual-write and dual-read into resumable reindex', async () => {
    const started = await service.start('test', {
      candidate: KEY_B,
      idempotencyKey: 'rotation-1',
      ownerId: 'setup-owner',
    });
    expect(started).toMatchObject({
      state: 'distributing',
      source: KEY_A,
      candidate: KEY_B,
      ownerId: 'setup-owner',
      fencingToken: 1,
      mutationStarted: false,
    });
    recordCandidateVerification(started.operationId);
    const activated = await service.activate('test', {
      operationId: started.operationId,
      ownerId: 'setup-owner',
      fencingToken: 1,
    });
    expect(activated).toMatchObject({ state: 'activation_dual_write', mutationStarted: true });
    await expect(service.get('test')).resolves.toMatchObject({
      stateRevision: 2,
      rotationState: 'activation_dual_write',
      writeMode: 'dual_write',
      current: KEY_B,
      previous: KEY_A,
      operationId: started.operationId,
    });

    // Dual-write is kept until Worker key-state caches expire.
    now += LOOKUP_HMAC_DUAL_WRITE_MIN_SECONDS;
    recordGenerationObservation(started.operationId);
    await service.observeGeneration('test', {
      operationId: started.operationId,
      ownerId: 'setup-owner',
      fencingToken: 1,
    });
    await expect(service.get('test')).resolves.toMatchObject({
      stateRevision: 3,
      rotationState: 'dual_read',
      writeMode: 'current_only',
      current: KEY_B,
      previous: KEY_A,
    });

    now += 121;
    const claimed = await service.claimNext('test', 'scheduled-owner');
    expect(claimed).toMatchObject({
      operationId: started.operationId,
      state: 'reindexing',
      ownerId: 'scheduled-owner',
      fencingToken: 2,
      leaseExpiresAt: now + 90,
      mutationStarted: true,
    });
    if (!claimed) throw new Error('missing_claim');
    const checkpoint = {
      operationId: claimed.operationId,
      ownerId: 'scheduled-owner',
      fencingToken: 2,
      checkpoint: { kind: 'email_exact', after_shard_id: 'pii-1', after_id: 'user-50' },
      sourceRowCount: 50,
    };
    await expect(service.checkpoint('test', checkpoint)).resolves.toMatchObject({
      state: 'reindexing',
      sourceRowCount: 50,
      checkpoint: { kind: 'email_exact', after_shard_id: 'pii-1', after_id: 'user-50' },
    });
    await expect(service.checkpoint('test', checkpoint)).resolves.toMatchObject({
      sourceRowCount: 50,
    });
  });

  it('is idempotent for the same request and rejects candidate reuse or conflict', async () => {
    const request = {
      candidate: KEY_B,
      idempotencyKey: 'rotation-1',
      ownerId: 'setup-owner',
    };
    const first = await service.start('test', request);
    await expect(service.start('test', request)).resolves.toMatchObject({
      operationId: first.operationId,
      candidate: KEY_B,
    });
    await expect(
      service.start('test', {
        ...request,
        candidate: { ...KEY_B, keyId: 'different-key' },
      })
    ).rejects.toThrow('lookup_hmac_rotation_idempotency_conflict');
  });

  it('keeps dual-write until Worker key-state caches can have expired', async () => {
    const started = await service.start('test', {
      candidate: KEY_B,
      idempotencyKey: 'rotation-dwell',
      ownerId: 'setup-owner',
    });
    recordCandidateVerification(started.operationId);
    const mutation = { operationId: started.operationId, ownerId: 'setup-owner', fencingToken: 1 };
    await service.activate('test', mutation);
    recordGenerationObservation(started.operationId);

    now += LOOKUP_HMAC_DUAL_WRITE_MIN_SECONDS - 1;
    await expect(service.observeGeneration('test', mutation)).rejects.toThrow(
      'lookup_hmac_dual_write_dwell_incomplete'
    );
    await expect(service.get('test')).resolves.toMatchObject({
      rotationState: 'activation_dual_write',
      writeMode: 'dual_write',
    });

    now += 1;
    await expect(service.observeGeneration('test', mutation)).resolves.toMatchObject({
      state: 'dual_read',
    });
    await expect(service.get('test')).resolves.toMatchObject({ writeMode: 'current_only' });
  });

  it('resumes an expired setup lease with a new fencing token', async () => {
    const request = {
      candidate: KEY_B,
      idempotencyKey: 'rotation-resume',
      ownerId: 'setup-owner',
    };
    const started = await service.start('test', request);
    recordCandidateVerification(started.operationId);

    now += 121;
    const resumedDistribution = await service.start('test', request);
    expect(resumedDistribution).toMatchObject({
      state: 'distributing',
      ownerId: 'setup-owner',
      fencingToken: 2,
      leaseExpiresAt: now + 120,
      mutationStarted: false,
    });
    await expect(
      service.activate('test', {
        operationId: started.operationId,
        ownerId: 'setup-owner',
        fencingToken: 1,
      })
    ).rejects.toThrow('lookup_hmac_rotation_stale_lease');
    await service.activate('test', {
      operationId: started.operationId,
      ownerId: 'setup-owner',
      fencingToken: 2,
    });

    // The activation's lease covers the dual-write dwell as well.
    now += 121 + LOOKUP_HMAC_DUAL_WRITE_MIN_SECONDS;
    const resumedActivation = await service.start('test', {
      ...request,
      ownerId: 'recovery-owner',
    });
    expect(resumedActivation).toMatchObject({
      state: 'activation_dual_write',
      ownerId: 'recovery-owner',
      fencingToken: 3,
      // A resumed dual-write lease also covers the dwell still ahead of it.
      leaseExpiresAt: now + 120 + LOOKUP_HMAC_DUAL_WRITE_MIN_SECONDS,
      mutationStarted: true,
    });
    recordGenerationObservation(started.operationId);
    await expect(
      service.observeGeneration('test', {
        operationId: started.operationId,
        ownerId: 'setup-owner',
        fencingToken: 2,
      })
    ).rejects.toThrow('lookup_hmac_rotation_stale_lease');
    await expect(
      service.observeGeneration('test', {
        operationId: started.operationId,
        ownerId: 'recovery-owner',
        fencingToken: 3,
      })
    ).resolves.toMatchObject({ state: 'dual_read' });
  });

  it('does not take over an unexpired idempotent operation from another owner', async () => {
    const request = {
      candidate: KEY_B,
      idempotencyKey: 'rotation-active-owner',
      ownerId: 'setup-owner',
    };
    await service.start('test', request);
    await expect(service.start('test', { ...request, ownerId: 'other-owner' })).rejects.toThrow(
      'directory_rewrite_lease_active'
    );
  });

  it('rejects stale fencing without changing checkpoint or counts', async () => {
    const started = await service.start('test', {
      candidate: KEY_B,
      idempotencyKey: 'rotation-1',
      ownerId: 'setup-owner',
    });
    recordCandidateVerification(started.operationId);
    await service.activate('test', {
      operationId: started.operationId,
      ownerId: 'setup-owner',
      fencingToken: 1,
    });
    // Dual-write is kept until Worker key-state caches expire.
    now += LOOKUP_HMAC_DUAL_WRITE_MIN_SECONDS;
    recordGenerationObservation(started.operationId);
    await service.observeGeneration('test', {
      operationId: started.operationId,
      ownerId: 'setup-owner',
      fencingToken: 1,
    });
    now += 121;
    await service.claimNext('test', 'scheduled-owner');
    await expect(
      service.checkpoint('test', {
        operationId: started.operationId,
        ownerId: 'setup-owner',
        fencingToken: 1,
        checkpoint: { after_id: 'stale' },
        sourceRowCount: 50,
      })
    ).rejects.toThrow('lookup_hmac_rotation_stale_lease');
    const row = database
      .prepare(
        `SELECT payload_json, row_count
           FROM control_key_states
          WHERE record_kind = 'lookup_hmac_rotation'
            AND state_key = ?`
      )
      .get(started.operationId) as { payload_json: string; row_count: number | null };
    expect(JSON.parse(row.payload_json)).toMatchObject({ authoritativeCheckpoint: {} });
    expect(row.row_count).toBeNull();
  });

  it('does not let another directory rewrite take over after key activation', async () => {
    const started = await service.start('test', {
      candidate: KEY_B,
      idempotencyKey: 'rotation-1',
      ownerId: 'setup-owner',
    });
    recordCandidateVerification(started.operationId);
    await service.activate('test', {
      operationId: started.operationId,
      ownerId: 'setup-owner',
      fencingToken: 1,
    });
    now += 500;
    await expect(
      service.start('test', {
        candidate: { ...KEY_A, generation: 3, keyId: 'lookup-key-3' },
        idempotencyKey: 'rotation-2',
        ownerId: 'other-owner',
      })
    ).rejects.toThrow('lookup_hmac_rotation_active');
    expect(
      database
        .prepare(
          `SELECT operation_id FROM control_leases
            WHERE lease_kind = 'directory_rewrite' AND lease_key = 'singleton'`
        )
        .get()
    ).toEqual({ operation_id: started.operationId });
  });

  it('snapshots every authoritative shard and completes verification and grace', async () => {
    insertAuthoritativeShards(database);
    const started = await service.start('test', {
      candidate: KEY_B,
      idempotencyKey: 'rotation-sources',
      ownerId: 'setup-owner',
    });
    recordCandidateVerification(started.operationId);
    await service.activate('test', {
      operationId: started.operationId,
      ownerId: 'setup-owner',
      fencingToken: 1,
    });
    // Dual-write is kept until Worker key-state caches expire.
    now += LOOKUP_HMAC_DUAL_WRITE_MIN_SECONDS;
    recordGenerationObservation(started.operationId);
    await service.observeGeneration('test', {
      operationId: started.operationId,
      ownerId: 'setup-owner',
      fencingToken: 1,
    });
    expect(
      database
        .prepare(
          `SELECT source_kind, data_role, shard_id, binding_ref
             FROM control_key_states
            WHERE record_kind = 'lookup_hmac_rotation_source'
            ORDER BY source_kind, shard_id`
        )
        .all()
    ).toEqual([
      {
        source_kind: 'account_id',
        data_role: 'tenant_core/users',
        shard_id: 'users-1',
        binding_ref: 'TDB_USERS_1',
      },
      {
        source_kind: 'email_exact',
        data_role: 'tenant_pii',
        shard_id: 'pii-1',
        binding_ref: 'TDB_PII_1',
      },
      {
        source_kind: 'external_subject',
        data_role: 'tenant_pii',
        shard_id: 'pii-1',
        binding_ref: 'TDB_PII_1',
      },
      {
        source_kind: 'external_subject',
        data_role: 'tenant_core/users',
        shard_id: 'users-1',
        binding_ref: 'TDB_USERS_1',
      },
    ]);

    now += 121;
    const claimed = await service.claimNext('test', 'scheduled-owner');
    if (!claimed) throw new Error('missing_claim');
    const mutation = {
      operationId: claimed.operationId,
      ownerId: 'scheduled-owner',
      fencingToken: claimed.fencingToken,
    };
    await expect(service.getNextSource('test', mutation)).resolves.toMatchObject({
      sourceKind: 'account_id',
      shardId: 'users-1',
      state: 'pending',
    });
    for (const [sourceKind, shardId, count] of [
      ['account_id', 'users-1', 2],
      ['email_exact', 'pii-1', 1],
      ['external_subject', 'pii-1', 1],
      ['external_subject', 'users-1', 1],
    ] as const) {
      await service.checkpointSource('test', {
        ...mutation,
        sourceKind,
        shardId,
        cursor: { after_created_at: 10, after_id: `${sourceKind}-last` },
        sourceRowCount: count,
        complete: true,
      });
    }
    await expect(service.getNextSource('test', mutation)).resolves.toBeNull();
    await expect(service.beginVerification('test', mutation)).resolves.toMatchObject({
      state: 'verifying',
      sourceRowCount: 5,
      leaseExpiresAt: now + 90,
    });
    await expect(service.getNextVerificationShard('test', mutation)).resolves.toMatchObject({
      lookupShardId: 'lookup-1',
      bindingRef: 'LOOKUP_DB_1',
      state: 'pending',
    });
    await expect(
      service.recordVerification('test', {
        ...mutation,
        currentRowCount: 4,
        result: {
          sourceShardsComplete: true,
          currentRowsValid: true,
          reservationsValid: true,
          routeReferencesValid: true,
        },
      })
    ).rejects.toThrow('lookup_hmac_verification_evidence_mismatch');
    await service.checkpointVerificationShard('test', {
      ...mutation,
      lookupShardId: 'lookup-1',
      cursor: { done: true },
      currentRowCount: 5,
      result: {
        currentRowsValid: true,
        reservationsValid: true,
        routeReferencesValid: true,
      },
      complete: true,
    });
    await expect(service.getNextVerificationShard('test', mutation)).resolves.toBeNull();
    const grace = await service.finalizeVerification('test', mutation);
    expect(grace).toMatchObject({ state: 'grace', verificationAttemptCount: 1 });
    await expect(service.completeGrace('test', mutation)).rejects.toThrow(
      'lookup_hmac_grace_not_elapsed'
    );

    now += 7 * 24 * 60 * 60 + 1;
    const graceClaim = await service.claimNext('test', 'grace-owner');
    if (!graceClaim) throw new Error('missing_grace_claim');
    const completionMutation = {
      operationId: graceClaim.operationId,
      ownerId: 'grace-owner',
      fencingToken: graceClaim.fencingToken,
    };
    await expect(service.completeGrace('test', completionMutation)).resolves.toMatchObject({
      state: 'complete',
      ownerId: null,
    });
    await expect(service.completeGrace('test', completionMutation)).resolves.toMatchObject({
      state: 'complete',
      ownerId: null,
    });
    await expect(service.get('test')).resolves.toMatchObject({
      rotationState: 'stable',
      previous: null,
      operationId: null,
      current: KEY_B,
    });
  });

  it('restarts authoritative scans twice and blocks on the third failed verification', async () => {
    insertAuthoritativeShards(database);
    const started = await service.start('test', {
      candidate: KEY_B,
      idempotencyKey: 'rotation-failures',
      ownerId: 'setup-owner',
    });
    recordCandidateVerification(started.operationId);
    const setupMutation = {
      operationId: started.operationId,
      ownerId: 'setup-owner',
      fencingToken: started.fencingToken,
    };
    await service.activate('test', setupMutation);
    // Dual-write is kept until Worker key-state caches expire.
    now += LOOKUP_HMAC_DUAL_WRITE_MIN_SECONDS;
    recordGenerationObservation(started.operationId);
    await service.observeGeneration('test', setupMutation);
    now += 121;
    const claimed = await service.claimNext('test', 'scheduled-owner');
    if (!claimed) throw new Error('missing_claim');
    const mutation = {
      operationId: claimed.operationId,
      ownerId: 'scheduled-owner',
      fencingToken: claimed.fencingToken,
    };
    const completeSources = async () => {
      for (const [sourceKind, shardId] of [
        ['account_id', 'users-1'],
        ['email_exact', 'pii-1'],
        ['external_subject', 'pii-1'],
        ['external_subject', 'users-1'],
      ] as const) {
        await service.checkpointSource('test', {
          ...mutation,
          sourceKind,
          shardId,
          cursor: { done: true },
          sourceRowCount: 1,
          complete: true,
        });
      }
    };
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await completeSources();
      await service.beginVerification('test', mutation);
      await service.checkpointVerificationShard('test', {
        ...mutation,
        lookupShardId: 'lookup-1',
        cursor: { done: true },
        currentRowCount: 3,
        result: {
          currentRowsValid: false,
          reservationsValid: true,
          routeReferencesValid: true,
        },
        complete: true,
      });
      const result = await service.finalizeVerification('test', mutation);
      expect(result).toMatchObject({
        state: attempt === 3 ? 'blocked' : 'reindexing',
        verificationAttemptCount: attempt,
      });
    }
    expect(
      database
        .prepare(
          `SELECT COUNT(*) AS count
             FROM control_key_states
            WHERE record_kind = 'lookup_hmac_verification_shard'
              AND operation_id = ?`
        )
        .get(started.operationId)
    ).toEqual({ count: 1 });
  });
});
