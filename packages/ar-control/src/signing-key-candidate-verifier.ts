import { signRuntimeRegistrySnapshotPayloadJws } from '@authrim/ar-lib-core';
import { getTenantDatabaseBindingPrefix } from '@authrim/ar-lib-core/services/tenant-database-naming';
import { runtimeRegistryPrivateJwkForSlot } from './lookup-registry-publisher';
import { signControlRuntimeSmokeRequestWithKey } from './runtime-smoke-signer';
import {
  consumeServiceBindingInvocation,
  type ServiceBindingInvocationBudget,
} from './service-binding-invocation-budget';
import type { ControlEnv, RuntimeSmokeServiceBinding } from './types';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const SAFE_WORKER = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const SAFE_ERROR = /^(?:runtime|control|lookup)_[a-z0-9_]{1,119}$/u;

function keyRotationTestBinding(environmentId: string): string {
  return `${getTenantDatabaseBindingPrefix(environmentId)}_KEY_ROTATION_TEST`;
}
export type SigningKeyVerificationPurpose = 'runtime_registry' | 'smoke_rpc';

export interface StagedSigningKeyRow {
  environmentId: string;
  purpose: SigningKeyVerificationPurpose;
  slot: 'A' | 'B';
  keyId: string;
}

export interface SigningKeyVerificationEvidence {
  staged: StagedSigningKeyRow;
  workerScriptName: string;
  status: 'succeeded' | 'failed';
  errorCode: string | null;
  verifiedAt: number | null;
}

export interface SigningKeyVerificationRepository {
  listStaged(): Promise<StagedSigningKeyRow[]>;
  record(evidence: SigningKeyVerificationEvidence, now: number): Promise<void>;
}

export interface SigningKeyCandidateVerificationSummary {
  attempted: number;
  succeeded: number;
  failed: number;
}

const SERVICE_BINDINGS = {
  'ar-lib-core': 'SMOKE_AR_LIB_CORE',
  'ar-discovery': 'SMOKE_AR_DISCOVERY',
  'ar-auth': 'SMOKE_AR_AUTH',
  'ar-token': 'SMOKE_AR_TOKEN',
  'ar-userinfo': 'SMOKE_AR_USERINFO',
  'ar-management': 'SMOKE_AR_MANAGEMENT',
  'ar-agent-access': 'SMOKE_AR_AGENT_ACCESS',
  'ar-async': 'SMOKE_AR_ASYNC',
  'ar-policy': 'SMOKE_AR_POLICY',
  'ar-saml': 'SMOKE_AR_SAML',
  'ar-bridge': 'SMOKE_AR_BRIDGE',
  'ar-vc': 'SMOKE_AR_VC',
  'ar-plugin-runner': 'SMOKE_AR_PLUGIN_RUNNER',
} as const satisfies Readonly<Record<string, keyof ControlEnv>>;

const REGISTRY_COMPONENTS = new Set([
  'ar-lib-core',
  'ar-discovery',
  'ar-auth',
  'ar-token',
  'ar-userinfo',
  'ar-management',
  'ar-saml',
  'ar-bridge',
  'ar-vc',
  'ar-plugin-runner',
]);

function targets(purpose: SigningKeyVerificationPurpose) {
  return Object.entries(SERVICE_BINDINGS).filter(
    ([component]) => purpose === 'smoke_rpc' || REGISTRY_COMPONENTS.has(component)
  );
}

function validateStaged(row: StagedSigningKeyRow): void {
  if (
    !SAFE_ID.test(row.environmentId) ||
    (row.purpose !== 'runtime_registry' && row.purpose !== 'smoke_rpc') ||
    (row.slot !== 'A' && row.slot !== 'B') ||
    !SAFE_ID.test(row.keyId)
  ) {
    throw new Error('control_signing_key_verification_staged_state_invalid');
  }
}

type CandidateVerificationBinding = RuntimeSmokeServiceBinding & {
  verifyControlKeyCandidate: NonNullable<RuntimeSmokeServiceBinding['verifyControlKeyCandidate']>;
};

function service(env: ControlEnv, bindingName: keyof ControlEnv): CandidateVerificationBinding {
  const binding = env[bindingName] as RuntimeSmokeServiceBinding | undefined;
  if (!binding || typeof binding.verifyControlKeyCandidate !== 'function') {
    throw new Error('control_signing_key_verification_service_missing');
  }
  return binding as CandidateVerificationBinding;
}

function errorCode(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  return SAFE_ERROR.test(code) ? code : 'control_signing_key_candidate_verification_failed';
}

export class D1SigningKeyVerificationRepository implements SigningKeyVerificationRepository {
  constructor(private readonly db: D1Database) {}

  async listStaged(): Promise<StagedSigningKeyRow[]> {
    const result = await this.db
      .prepare(
        `SELECT environment_id, key_purpose, slot, key_id
           FROM control_key_states
          WHERE record_kind = 'signing_key'
            AND state = 'staged'
            AND key_purpose IN ('runtime_registry', 'smoke_rpc')
          ORDER BY environment_id, key_purpose
          LIMIT 2`
      )
      .all<{
        environment_id: string;
        key_purpose: SigningKeyVerificationPurpose;
        slot: 'a' | 'b' | 'A' | 'B';
        key_id: string;
      }>();
    return result.results.map((row) => ({
      environmentId: row.environment_id,
      purpose: row.key_purpose,
      slot: row.slot.toUpperCase() === 'B' ? 'B' : 'A',
      keyId: row.key_id,
    }));
  }

  async record(evidence: SigningKeyVerificationEvidence, now: number): Promise<void> {
    validateStaged(evidence.staged);
    const slot = evidence.staged.slot.toLowerCase();
    const registered = await this.db
      .prepare(
        `SELECT key_fingerprint
           FROM control_key_states
          WHERE environment_id = ?
            AND record_kind = 'signing_key'
            AND key_purpose = ?
            AND key_id = ?
            AND slot = ?`
      )
      .bind(evidence.staged.environmentId, evidence.staged.purpose, evidence.staged.keyId, slot)
      .all<{ key_fingerprint: string }>();
    const registeredKey = registered.results[0];
    if (!registeredKey || registered.results.length !== 1 || !registeredKey.key_fingerprint) {
      throw new Error('control_signing_key_verification_key_not_found');
    }
    const operationId = `signing_key_verify:${evidence.staged.purpose}:${evidence.staged.keyId}`;
    const payloadJson = JSON.stringify({
      slot,
      publicKeyFingerprint: registeredKey.key_fingerprint,
      verifiedAt: evidence.verifiedAt,
    });
    await this.db
      .prepare(
        `INSERT INTO control_operation_targets (
           operation_id, target_kind, target_key, environment_id, service_name,
           subject_id, secondary_key, status, attempt_count, last_error_code,
           payload_json, created_at, completed_at, updated_at
         ) VALUES (?, 'signing_key_verification', ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
         ON CONFLICT(operation_id, target_kind, target_key)
         DO UPDATE SET
           service_name = excluded.service_name,
           subject_id = excluded.subject_id,
           secondary_key = excluded.secondary_key,
           status = excluded.status,
           attempt_count = control_operation_targets.attempt_count + 1,
           last_error_code = excluded.last_error_code,
           payload_json = excluded.payload_json,
           completed_at = excluded.completed_at,
           updated_at = excluded.updated_at`
      )
      .bind(
        operationId,
        evidence.workerScriptName,
        evidence.staged.environmentId,
        evidence.workerScriptName,
        evidence.staged.keyId,
        evidence.staged.purpose,
        evidence.status,
        evidence.errorCode,
        payloadJson,
        now,
        evidence.verifiedAt,
        now
      )
      .run();
  }
}

export class SigningKeyCandidateVerifier {
  constructor(
    private readonly repository: SigningKeyVerificationRepository,
    private readonly env: ControlEnv,
    private readonly now: () => number,
    private readonly serviceBindingBudget?: ServiceBindingInvocationBudget
  ) {}

  async reconcile(): Promise<SigningKeyCandidateVerificationSummary> {
    const stagedRows = await this.repository.listStaged();
    const summary: SigningKeyCandidateVerificationSummary = {
      attempted: 0,
      succeeded: 0,
      failed: 0,
    };
    for (const staged of stagedRows) {
      validateStaged(staged);
      for (const [component, bindingName] of targets(staged.purpose)) {
        if (!consumeServiceBindingInvocation(this.serviceBindingBudget)) return summary;
        summary.attempted += 1;
        const workerScriptName = `${staged.environmentId}-${component}`;
        if (!SAFE_WORKER.test(workerScriptName)) {
          throw new Error('control_signing_key_verification_target_invalid');
        }
        try {
          const result = await this.verifyTarget(
            staged,
            workerScriptName,
            service(this.env, bindingName)
          );
          if (
            result.purpose !== staged.purpose ||
            result.keyId !== staged.keyId ||
            result.targetWorker !== workerScriptName ||
            !Number.isSafeInteger(result.verifiedAt) ||
            result.verifiedAt < 1
          ) {
            throw new Error('control_signing_key_verification_result_mismatch');
          }
          await this.repository.record(
            {
              staged,
              workerScriptName,
              status: 'succeeded',
              errorCode: null,
              verifiedAt: result.verifiedAt,
            },
            this.now()
          );
          summary.succeeded += 1;
        } catch (error) {
          await this.repository.record(
            {
              staged,
              workerScriptName,
              status: 'failed',
              errorCode: errorCode(error),
              verifiedAt: null,
            },
            this.now()
          );
          summary.failed += 1;
        }
      }
    }
    return summary;
  }

  private async verifyTarget(
    staged: StagedSigningKeyRow,
    workerScriptName: string,
    binding: CandidateVerificationBinding
  ) {
    if (staged.purpose === 'smoke_rpc') {
      const token = await signControlRuntimeSmokeRequestWithKey({
        env: this.env,
        slot: staged.slot,
        keyId: staged.keyId,
        now: this.now(),
        request: {
          environmentId: staged.environmentId,
          operationId: `keyverify-${staged.slot.toLowerCase()}-${this.now()}`,
          attempt: 1,
          targetWorker: workerScriptName,
          bindingRef: keyRotationTestBinding(staged.environmentId),
          expectedMigrationGeneration: 1,
          dataRole: 'tenant_core/default',
          residencyPartition: 'default',
        },
      });
      return binding.verifyControlKeyCandidate({ purpose: 'smoke_rpc', token });
    }

    const payload = new TextEncoder().encode(
      `authrim-key-verification:${staged.environmentId}:${staged.keyId}:${workerScriptName}`
    );
    const token = await signRuntimeRegistrySnapshotPayloadJws({
      payload,
      privateJwk: runtimeRegistryPrivateJwkForSlot(this.env, staged.slot, staged.keyId),
      keyId: staged.keyId,
    });
    return binding.verifyControlKeyCandidate({
      purpose: 'runtime_registry',
      token,
      payload,
      keyId: staged.keyId,
    });
  }
}

export const SIGNING_KEY_VERIFICATION_TARGETS = {
  runtimeRegistry: targets('runtime_registry').map(([component]) => component),
  smokeRpc: targets('smoke_rpc').map(([component]) => component),
} as const;
