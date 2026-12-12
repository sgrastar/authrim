import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { D1SigningKeyVerificationRepository } from '../signing-key-candidate-verifier';
import { controlDatabase, d1Over } from './support/sqlite-d1';

describe('D1SigningKeyVerificationRepository', () => {
  let database: DatabaseSync;
  let repository: D1SigningKeyVerificationRepository;

  beforeEach(() => {
    database = controlDatabase({ foreignKeys: true });
    database.exec(
      `INSERT INTO control_environments (
         environment_id, environment_name, issuer, lifecycle_state, created_at, updated_at
       ) VALUES ('test', 'test', 'urn:authrim:control:test', 'active', 1, 1);
       INSERT INTO control_key_states (
         environment_id, record_kind, state_key, key_purpose, slot, key_id,
         key_fingerprint, state, payload_json, updated_at
       ) VALUES (
         'test', 'signing_key', 'smoke_rpc:b', 'smoke_rpc', 'b', 'smoke-v2',
         '${'a'.repeat(64)}', 'staged',
         '{"kty":"OKP","crv":"Ed25519","x":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","kid":"smoke-v2","alg":"EdDSA"}',
         100
       )`
    );
    repository = new D1SigningKeyVerificationRepository(d1Over(database));
  });

  afterEach(() => database.close());

  it('lists staged public metadata and upserts bounded redacted evidence', async () => {
    await expect(repository.listStaged()).resolves.toEqual([
      { environmentId: 'test', purpose: 'smoke_rpc', slot: 'B', keyId: 'smoke-v2' },
    ]);
    const staged = (await repository.listStaged())[0];
    await repository.record(
      {
        staged,
        workerScriptName: 'test-ar-auth',
        status: 'failed',
        errorCode: 'runtime_key_verification_smoke_keys_unavailable',
        verifiedAt: null,
      },
      101
    );
    await repository.record(
      {
        staged,
        workerScriptName: 'test-ar-auth',
        status: 'succeeded',
        errorCode: null,
        verifiedAt: 102,
      },
      102
    );

    const row = database
      .prepare(
        `SELECT status, attempt_count, last_error_code, payload_json, updated_at
           FROM control_operation_targets
          WHERE target_kind = 'signing_key_verification'`
      )
      .get() as {
      status: string;
      attempt_count: number;
      last_error_code: string | null;
      payload_json: string;
      updated_at: number;
    };
    const payload = JSON.parse(row.payload_json) as { verifiedAt: number | null };
    expect({
      status: row.status,
      attempt_count: row.attempt_count,
      last_error_code: row.last_error_code,
      verified_at: payload.verifiedAt,
      updated_at: row.updated_at,
    }).toEqual({
      status: 'succeeded',
      attempt_count: 2,
      last_error_code: null,
      verified_at: 102,
      updated_at: 102,
    });
  });

  it('cannot persist evidence for an unregistered key', async () => {
    await expect(
      repository.record(
        {
          staged: {
            environmentId: 'test',
            purpose: 'smoke_rpc',
            slot: 'A',
            keyId: 'unknown',
          },
          workerScriptName: 'test-ar-auth',
          status: 'succeeded',
          errorCode: null,
          verifiedAt: 102,
        },
        102
      )
    ).rejects.toThrow();
  });
});
