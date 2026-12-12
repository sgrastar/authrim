import { resolve } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { exportJWK, generateKeyPair, type JWK } from 'jose';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { signBootstrapAcceleratorProof } from '@authrim/ar-lib-core/control-plane';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import {
  admitInitialBootstrapAcceleration,
  advanceInitialBootstrap,
  bootstrapAcceleratorFailureCode,
  releaseInitialBootstrapAcceleration,
} from '../bootstrap-accelerator';
import type { ControlEnv } from '../types';

type SqlValue = string | number | null | Uint8Array;
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const NOW = 1_786_406_400;
let privateJwk: JWK;

class BoundStatement {
  constructor(
    private readonly statement: StatementSync,
    private readonly values: SqlValue[]
  ) {}

  async run() {
    const result = this.statement.run(...this.values);
    return { success: true, results: [], meta: { changes: Number(result.changes) } };
  }

  async first<T>() {
    return (this.statement.get(...this.values) as T | undefined) ?? null;
  }

  async all<T>() {
    return {
      success: true,
      results: this.statement.all(...this.values) as T[],
      meta: { changes: 0 },
    };
  }
}

class PreparedStatement {
  constructor(private readonly statement: StatementSync) {}

  bind(...values: unknown[]) {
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
    async batch(statements: BoundStatement[]) {
      return Promise.all(statements.map((statement) => statement.run()));
    },
  } as unknown as D1Database;
}

beforeAll(async () => {
  const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  privateJwk = { ...(await exportJWK(pair.privateKey)), kid: 'smoke-a', alg: 'EdDSA', use: 'sig' };
});

describe('initial bootstrap accelerator admission', () => {
  let database: DatabaseSync;
  let env: ControlEnv;

  beforeEach(() => {
    database = new DatabaseSync(':memory:');
    database.exec('PRAGMA foreign_keys = ON');
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/control/d1'))) {
      database.exec(sql);
    }
    const handoffJson = JSON.stringify({
      ownershipFingerprint: 'a'.repeat(64),
      releaseManifestDigest: 'b'.repeat(64),
      observedDeploymentId: null,
      observedVersionId: null,
      verificationErrorCode: null,
      verifiedAt: null,
      acceptedAt: null,
      updatedAt: 1,
    });
    database
      .prepare(
        `INSERT INTO control_environments (
           environment_id, environment_name, issuer, lifecycle_state,
           bootstrap_handoff_state, bootstrap_handoff_json, created_at, updated_at
         ) VALUES ('test', 'test', 'urn:authrim:control:test', 'creating',
                   'pending_verification', ?, 1, 1)`
      )
      .run(handoffJson);
    env = {
      CONTROL_DB: d1(database),
      AUTHRIM_ENVIRONMENT_NAME: 'test',
      SMOKE_RPC_SIGNING_ACTIVE_SLOT: 'A',
      SMOKE_RPC_SIGNING_JWK_SLOT_A: JSON.stringify(privateJwk),
    } as unknown as ControlEnv;
  });

  async function proof(jti: string) {
    return signBootstrapAcceleratorProof({
      environmentId: 'test',
      jti,
      privateJwk,
      keyId: 'smoke-a',
      now: NOW,
    });
  }

  it('permits only the separately signed log-readiness purpose after bootstrap acceptance', async () => {
    database.exec(
      "UPDATE control_environments SET bootstrap_handoff_state='accepted', updated_at=1 WHERE environment_id='test'"
    );
    const signed = await signBootstrapAcceleratorProof({
      environmentId: 'test',
      jti: 'probe-attempt',
      purpose: 'log_archive_readiness',
      probeDigest: 'd'.repeat(64),
      privateJwk,
      keyId: 'smoke-a',
      now: NOW,
    });
    await expect(
      admitInitialBootstrapAcceleration({ env, proof: signed, now: NOW })
    ).rejects.toThrow();
    const admission = await admitInitialBootstrapAcceleration({
      env,
      proof: signed,
      purpose: 'log_archive_readiness',
      now: NOW,
    });
    expect(admission.state).toBe('acquired');
    if (admission.state === 'acquired')
      await releaseInitialBootstrapAcceleration({ env, claims: admission.claims });
    expect(
      (
        await admitInitialBootstrapAcceleration({
          env,
          proof: await proof('old-advance'),
          now: NOW,
        })
      ).state
    ).toBe('inactive');
  });

  it('admits one pending-handoff execution and rejects replay or overlap', async () => {
    const first = await admitInitialBootstrapAcceleration({
      env,
      proof: await proof('setup-proof-1'),
      now: NOW,
    });
    expect(first.state).toBe('acquired');
    await expect(
      admitInitialBootstrapAcceleration({ env, proof: await proof('setup-proof-1'), now: NOW })
    ).resolves.toEqual({ state: 'replayed' });
    await expect(
      admitInitialBootstrapAcceleration({ env, proof: await proof('setup-proof-2'), now: NOW })
    ).resolves.toEqual({ state: 'busy' });

    if (first.state !== 'acquired') throw new Error('expected_acquired_admission');
    await releaseInitialBootstrapAcceleration({ env, claims: first.claims });
    await expect(
      admitInitialBootstrapAcceleration({ env, proof: await proof('setup-proof-3'), now: NOW })
    ).resolves.toMatchObject({ state: 'acquired' });
  });

  it('does not admit work after the handoff is accepted', async () => {
    database.exec(
      `UPDATE control_environments
          SET bootstrap_handoff_state = 'accepted', updated_at = 2
        WHERE environment_id = 'test'`
    );
    await expect(
      admitInitialBootstrapAcceleration({ env, proof: await proof('setup-proof-4'), now: NOW })
    ).resolves.toEqual({ state: 'inactive' });
  });

  it('advances tokenless operator smoke work without requiring provider API credentials', async () => {
    env.CLOUDFLARE_ACCOUNT_ID = 'account-id';

    await expect(advanceInitialBootstrap({ env, now: () => NOW })).resolves.toEqual({
      attempted: 0,
      succeeded: 0,
      deferred: 0,
      blocked: 0,
    });
  });

  it('exposes only bounded internal error codes', () => {
    expect(
      bootstrapAcceleratorFailureCode(new Error('control_worker_smoke_service_binding_missing'))
    ).toBe('control_worker_smoke_service_binding_missing');
    expect(bootstrapAcceleratorFailureCode(new Error('request failed with secret abc'))).toBe(
      'bootstrap_accelerator_advance_failed'
    );
  });
});
