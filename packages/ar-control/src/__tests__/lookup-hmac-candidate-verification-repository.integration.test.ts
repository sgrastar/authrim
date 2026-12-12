import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  D1LookupHmacCandidateVerificationRepository,
  LOOKUP_HMAC_VERIFICATION_COMPONENTS,
  type DistributingLookupHmacRotation,
} from '../lookup-hmac-candidate-verifier';
import { controlDatabase, d1Over } from './support/sqlite-d1';

const rotation: DistributingLookupHmacRotation = {
  environmentId: 'test',
  operationId: 'hmac-rotation-1',
  current: {
    generation: 1,
    keyId: 'lookup-v1',
    slot: 'A',
    fingerprint: 'a'.repeat(64),
  },
  candidate: {
    generation: 2,
    keyId: 'lookup-v2',
    slot: 'B',
    fingerprint: 'b'.repeat(64),
  },
};

describe('D1LookupHmacCandidateVerificationRepository', () => {
  let database: DatabaseSync;
  let repository: D1LookupHmacCandidateVerificationRepository;

  beforeEach(() => {
    database = controlDatabase({ foreignKeys: true });
    database.exec(
      `INSERT INTO control_environments (
         environment_id, environment_name, issuer, lifecycle_state, created_at, updated_at
       ) VALUES ('test', 'test', 'urn:authrim:control:test', 'active', 1, 1);
       INSERT INTO control_operations (
         operation_id, environment_id, operation_kind, idempotency_key, status,
         requested_by_type, fencing_token, created_at, updated_at
       ) VALUES (
         'hmac-rotation-1', 'test', 'rotate_lookup_hmac', 'lookup-hmac-v2', 'running',
         'setup', 1, 1, 1
       );
       INSERT INTO control_key_states (
         environment_id, record_kind, state_key, operation_id, normalization_version,
         key_generation, key_id, slot, key_fingerprint,
         secondary_key_generation, secondary_key_id, secondary_slot, secondary_key_fingerprint,
         state, payload_json, updated_at
       ) VALUES (
         'test', 'lookup_hmac_rotation', 'hmac-rotation-1', 'hmac-rotation-1', 1,
         1, 'lookup-v1', 'A', '${'a'.repeat(64)}',
         2, 'lookup-v2', 'B', '${'b'.repeat(64)}',
         'distributing', '{"authoritativeCheckpoint":{},"verificationResult":null,"verificationAttemptCount":0}', 1
       )`
    );
    repository = new D1LookupHmacCandidateVerificationRepository(d1Over(database));
  });

  afterEach(() => database.close());

  it('records only the fixed target set and reports complete exact evidence', async () => {
    for (const component of LOOKUP_HMAC_VERIFICATION_COMPONENTS) {
      await repository.record(
        {
          rotation,
          phase: 'distribution',
          workerScriptName: `test-${component}`,
          status: 'succeeded',
          currentDigest: 'c'.repeat(64),
          candidateDigest: 'd'.repeat(64),
          observedStateRevision: null,
          errorCode: null,
          verifiedAt: 100,
        },
        100
      );
    }

    await expect(repository.status('test', rotation.operationId, 'distribution')).resolves.toEqual({
      phase: 'distribution',
      expected: 10,
      succeeded: 10,
      failed: 0,
      pending: [],
      complete: true,
    });
    const rows = database
      .prepare(
        `SELECT payload_json
           FROM control_operation_targets
          WHERE target_kind = 'hmac_candidate_verification'`
      )
      .all() as Array<{ payload_json: string }>;
    expect(rows).toHaveLength(10);
    for (const row of rows) {
      const payload = JSON.parse(row.payload_json) as {
        currentDigest: string;
        candidateDigest: string;
      };
      expect(payload.currentDigest).toHaveLength(64);
      expect(payload.candidateDigest).toHaveLength(64);
      expect(row.payload_json).not.toContain('secret');
    }
  });

  it('rejects unknown targets and malformed phase evidence before persistence', async () => {
    await expect(
      repository.record(
        {
          rotation,
          phase: 'distribution',
          workerScriptName: 'test-unknown',
          status: 'succeeded',
          currentDigest: 'c'.repeat(64),
          candidateDigest: 'd'.repeat(64),
          observedStateRevision: null,
          errorCode: null,
          verifiedAt: 100,
        },
        100
      )
    ).rejects.toThrow('control_lookup_hmac_candidate_evidence_invalid');
    await expect(
      repository.record(
        {
          rotation,
          phase: 'generation',
          workerScriptName: 'test-ar-auth',
          status: 'succeeded',
          currentDigest: 'c'.repeat(64),
          candidateDigest: null,
          observedStateRevision: 2,
          errorCode: null,
          verifiedAt: 100,
        },
        100
      )
    ).rejects.toThrow('control_lookup_hmac_candidate_evidence_invalid');
    expect(
      database
        .prepare(
          `SELECT COUNT(*) AS count FROM control_operation_targets
            WHERE target_kind = 'hmac_candidate_verification'`
        )
        .get()
    ).toEqual({ count: 0 });
  });

  it('fails closed when persisted evidence contains an unexpected target', async () => {
    database
      .prepare(
        `INSERT INTO control_operation_targets (
           operation_id, target_kind, target_key, environment_id, service_name,
           secondary_key, status, attempt_count, last_error_code, payload_json,
           created_at, updated_at
         ) VALUES (?, 'hmac_candidate_verification', ?, 'test', ?, ?, 'succeeded', 1, NULL, ?, 100, 100)`
      )
      .run(
        rotation.operationId,
        'distribution:test-unknown',
        'test-unknown',
        'distribution',
        JSON.stringify({
          currentKeyGeneration: 1,
          candidateKeyGeneration: 2,
          currentDigest: 'c'.repeat(64),
          candidateDigest: 'd'.repeat(64),
          observedStateRevision: null,
          verifiedAt: 100,
        })
      );

    await expect(repository.status('test', rotation.operationId, 'distribution')).rejects.toThrow(
      'control_lookup_hmac_verification_status_invalid'
    );
  });
});
