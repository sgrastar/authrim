import type { D1Result } from '@cloudflare/workers-types';
import type {
  ControlLookupHmacKeyMetadata,
  ControlLookupHmacRotationCheckpointRequest,
  ControlLookupHmacRotationMutationRequest,
  ControlLookupHmacRotationSourceCheckpointRequest,
  ControlLookupHmacRotationSourceShardView,
  ControlLookupHmacRotationSourceKind,
  ControlLookupHmacRotationVerificationShardCheckpointRequest,
  ControlLookupHmacRotationVerificationShardView,
  ControlLookupHmacRotationStartRequest,
  ControlLookupHmacRotationVerificationRequest,
  ControlLookupHmacRotationView,
  ControlLookupHmacKeyStateView,
} from '@authrim/ar-lib-core/control-plane';
import { nextDirectoryRewriteFencingToken } from '@authrim/ar-lib-core/control-plane';
import { LOOKUP_HMAC_VERIFICATION_COMPONENTS } from './lookup-hmac-candidate-verifier';

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const HEX_DIGEST = /^[a-f0-9]{64}$/u;
const SETUP_TRANSITION_LEASE_SECONDS = 120;
/**
 * How long the key state stays in dual-write before anyone may write with the new key only: a
 * Worker may hold the state from before the activation in its cache (30 seconds) after reading
 * it from KV, whose copies can lag by up to a minute. Until both have passed, a Worker may still
 * read only the previous key and miss what is written with the new one alone.
 */
export const LOOKUP_HMAC_DUAL_WRITE_MIN_SECONDS = 120;
const SCHEDULED_REWRITE_LEASE_SECONDS = 90;
const MAX_CHECKPOINT_BYTES = 4096;

interface EvidenceRow {
  target_key: string;
  service_name: string | null;
  status: string;
  payload_json: string;
}

interface RawRotationRow {
  operation_id: string;
  state: ControlLookupHmacRotationView['state'];
  source_key_generation: number;
  source_key_id: string;
  source_key_slot: 'A' | 'B';
  source_key_fingerprint: string;
  candidate_key_generation: number;
  candidate_key_id: string;
  candidate_key_slot: 'A' | 'B';
  candidate_key_fingerprint: string;
  source_row_count: number | null;
  current_row_count: number | null;
  grace_expires_at: number | null;
  payload_json: string;
  updated_at: number;
  owner_id: string | null;
  fencing_token: number | null;
  lease_expires_at: number | null;
  mutation_started: number | null;
}

interface RawStateRow {
  row_count: number | null;
  payload_json: string;
  rotation_state: ControlLookupHmacKeyStateView['rotationState'];
  write_mode: ControlLookupHmacKeyStateView['writeMode'];
  current_key_generation: number;
  current_key_id: string;
  current_key_slot: 'A' | 'B';
  current_key_fingerprint: string;
  previous_key_generation: number | null;
  previous_key_id: string | null;
  previous_key_slot: 'A' | 'B' | null;
  previous_key_fingerprint: string | null;
  operation_id: string | null;
  updated_at: number;
}

interface RawRotationSourceRow {
  state_key: string;
  operation_id: string;
  source_kind: ControlLookupHmacRotationSourceKind;
  data_role: 'tenant_core/users' | 'tenant_pii';
  shard_id: string;
  binding_ref: string;
  state: ControlLookupHmacRotationSourceShardView['state'];
  row_count: number | null;
  completed_at: number | null;
  payload_json: string;
  updated_at: number;
}

interface RawRotationVerificationShardRow {
  state_key: string;
  operation_id: string;
  shard_id: string;
  binding_ref: string;
  state: ControlLookupHmacRotationVerificationShardView['state'];
  row_count: number | null;
  completed_at: number | null;
  payload_json: string;
  updated_at: number;
}

interface RotationPayload {
  authoritativeCheckpoint: Record<string, unknown>;
  verificationResult: ControlLookupHmacRotationVerificationRequest['result'] | null;
  verificationAttemptCount: number;
}

function parseRotationPayload(raw: string): RotationPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error('lookup_hmac_rotation_checkpoint_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('lookup_hmac_rotation_checkpoint_invalid');
  }
  const record = parsed as {
    authoritativeCheckpoint?: unknown;
    verificationResult?: unknown;
    verificationAttemptCount?: unknown;
  };
  const checkpoint =
    record.authoritativeCheckpoint === undefined ? {} : record.authoritativeCheckpoint;
  if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) {
    throw new Error('lookup_hmac_rotation_checkpoint_invalid');
  }
  const attemptCount =
    record.verificationAttemptCount === undefined ? 0 : Number(record.verificationAttemptCount);
  if (!Number.isSafeInteger(attemptCount) || attemptCount < 0) {
    throw new Error('lookup_hmac_rotation_checkpoint_invalid');
  }
  const result =
    record.verificationResult === undefined || record.verificationResult === null
      ? null
      : verificationResult(record.verificationResult);
  return {
    authoritativeCheckpoint: checkpoint as Record<string, unknown>,
    verificationResult: result,
    verificationAttemptCount: attemptCount,
  };
}

export function validateLookupHmacKeyMetadata(
  value: unknown,
  code = 'invalid_lookup_hmac_key_metadata'
): ControlLookupHmacKeyMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(code);
  const candidate = value as Record<string, unknown>;
  if (
    Object.keys(candidate).length !== 4 ||
    Object.keys(candidate).some(
      (key) => !['generation', 'keyId', 'slot', 'fingerprint'].includes(key)
    ) ||
    !Number.isSafeInteger(candidate.generation) ||
    (candidate.generation as number) < 1 ||
    typeof candidate.keyId !== 'string' ||
    !SAFE_ID.test(candidate.keyId) ||
    (candidate.slot !== 'A' && candidate.slot !== 'B') ||
    typeof candidate.fingerprint !== 'string' ||
    !HEX_DIGEST.test(candidate.fingerprint)
  ) {
    throw new Error(code);
  }
  return {
    generation: candidate.generation as number,
    keyId: candidate.keyId,
    slot: candidate.slot,
    fingerprint: candidate.fingerprint,
  };
}

function metadata(
  generation: number | null,
  keyId: string | null,
  slot: 'A' | 'B' | null,
  fingerprint: string | null
): ControlLookupHmacKeyMetadata | null {
  if ([generation, keyId, slot, fingerprint].every((value) => value === null)) return null;
  return validateLookupHmacKeyMetadata({ generation, keyId, slot, fingerprint });
}

function view(row: RawStateRow): ControlLookupHmacKeyStateView {
  const current = metadata(
    row.current_key_generation,
    row.current_key_id,
    row.current_key_slot,
    row.current_key_fingerprint
  );
  if (!current) throw new Error('lookup_hmac_key_state_row_invalid');
  let stateRevision = row.row_count !== null ? Number(row.row_count) : null;
  if (stateRevision === null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload_json) as unknown;
    } catch {
      throw new Error('lookup_hmac_key_state_row_invalid');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('lookup_hmac_key_state_row_invalid');
    }
    const candidate = (parsed as { stateRevision?: unknown }).stateRevision;
    stateRevision = candidate === undefined ? 1 : Number(candidate);
  }
  if (!Number.isSafeInteger(stateRevision) || stateRevision < 1) {
    throw new Error('lookup_hmac_key_state_row_invalid');
  }
  const activeOperationId =
    row.operation_id !== null &&
    row.rotation_state === 'stable' &&
    row.operation_id.startsWith('op_key_init_')
      ? null
      : row.operation_id;
  return {
    stateRevision,
    rotationState: row.rotation_state,
    writeMode: row.write_mode,
    current,
    previous: metadata(
      row.previous_key_generation,
      row.previous_key_id,
      row.previous_key_slot,
      row.previous_key_fingerprint
    ),
    operationId: activeOperationId,
    updatedAt: row.updated_at,
  };
}

export class LookupHmacKeyStateService {
  constructor(
    private readonly database: D1Database,
    private readonly now: () => number
  ) {}

  private async assertNoActiveDisasterRecovery(environmentId: string): Promise<void> {
    const activeDr = await this.database
      .prepare(
        `SELECT operation_id
           FROM control_disaster_recovery_operations
          WHERE environment_id = ?
            AND state NOT IN ('completed', 'canceled', 'rolled_back')
          LIMIT 1`
      )
      .bind(environmentId)
      .first<{ operation_id: string }>();
    if (activeDr) {
      throw new Error('control_tenant_dr_lookup_topology_locked');
    }
  }

  private async verifyCandidateEvidenceAndBuildGate(
    environmentId: string,
    operationId: string,
    phase: 'distribution' | 'generation'
  ): Promise<{ sql: string; params: unknown[] }> {
    const errorCode =
      phase === 'distribution'
        ? 'lookup_hmac_candidate_verification_incomplete'
        : 'lookup_hmac_generation_observation_incomplete';
    const expectedWorkers = LOOKUP_HMAC_VERIFICATION_COMPONENTS.map(
      (component) => `${environmentId}-${component}`
    );
    const expectedSet = new Set(expectedWorkers);
    const rowsResult = await this.database
      .prepare(
        `SELECT target_key, service_name, status, payload_json
           FROM control_operation_targets
          WHERE environment_id = ?
            AND operation_id = ?
            AND target_kind = 'hmac_candidate_verification'
            AND secondary_key = ?`
      )
      .bind(environmentId, operationId, phase)
      .all<EvidenceRow>();
    const rows = rowsResult.results;
    if (rows.length !== expectedWorkers.length) {
      throw new Error(errorCode);
    }
    const seen = new Set<string>();
    let expectedCurrentDigest: string | null = null;
    let expectedCandidateDigest: string | null = null;
    let expectedObservedRevision: number | null = null;
    for (const row of rows) {
      if (
        row.status !== 'succeeded' ||
        typeof row.service_name !== 'string' ||
        !expectedSet.has(row.service_name) ||
        seen.has(row.service_name)
      ) {
        throw new Error(errorCode);
      }
      seen.add(row.service_name);
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.payload_json) as unknown;
      } catch {
        throw new Error(errorCode);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(errorCode);
      }
      const payload = parsed as {
        currentDigest?: unknown;
        candidateDigest?: unknown;
        observedStateRevision?: unknown;
      };
      if (phase === 'distribution') {
        if (
          typeof payload.currentDigest !== 'string' ||
          !HEX_DIGEST.test(payload.currentDigest) ||
          typeof payload.candidateDigest !== 'string' ||
          !HEX_DIGEST.test(payload.candidateDigest)
        ) {
          throw new Error(errorCode);
        }
        expectedCurrentDigest ??= payload.currentDigest;
        expectedCandidateDigest ??= payload.candidateDigest;
        if (
          payload.currentDigest !== expectedCurrentDigest ||
          payload.candidateDigest !== expectedCandidateDigest
        ) {
          throw new Error(errorCode);
        }
      } else {
        if (
          !Number.isSafeInteger(payload.observedStateRevision) ||
          (payload.observedStateRevision as number) < 1
        ) {
          throw new Error(errorCode);
        }
        expectedObservedRevision ??= payload.observedStateRevision as number;
        if (payload.observedStateRevision !== expectedObservedRevision) {
          throw new Error(errorCode);
        }
      }
    }
    const exactMatchDisjunction = rows
      .map(() => '(evidence.target_key = ? AND evidence.payload_json = ?)')
      .join(' OR ');
    const exactMatchParams = rows.flatMap((row) => [row.target_key, row.payload_json]);
    return {
      sql: `
        AND (
          SELECT COUNT(*)
            FROM control_operation_targets evidence
           WHERE evidence.environment_id = ?
             AND evidence.operation_id = ?
             AND evidence.target_kind = 'hmac_candidate_verification'
             AND evidence.secondary_key = ?
             AND evidence.status = 'succeeded'
             AND (${exactMatchDisjunction})
        ) = ${expectedWorkers.length}
        AND (
          SELECT COUNT(*)
            FROM control_operation_targets evidence
           WHERE evidence.environment_id = ?
             AND evidence.operation_id = ?
             AND evidence.target_kind = 'hmac_candidate_verification'
             AND evidence.secondary_key = ?
        ) = ${expectedWorkers.length}`,
      params: [
        environmentId,
        operationId,
        phase,
        ...exactMatchParams,
        environmentId,
        operationId,
        phase,
      ],
    };
  }

  async initialize(
    environmentId: string,
    input: { current: ControlLookupHmacKeyMetadata }
  ): Promise<ControlLookupHmacKeyStateView> {
    if (!SAFE_ID.test(environmentId)) throw new Error('invalid_lookup_hmac_environment');
    const current = validateLookupHmacKeyMetadata(input.current);
    const environment = await this.database
      .prepare(`SELECT environment_id FROM control_environments WHERE environment_id = ?`)
      .bind(environmentId)
      .first<{ environment_id: string }>();
    if (!environment) throw new Error('control_environment_not_found');
    const existing = await this.get(environmentId);
    if (existing) {
      if (
        existing.rotationState !== 'stable' ||
        existing.writeMode !== 'current_only' ||
        existing.previous !== null ||
        existing.operationId !== null ||
        existing.current.generation !== current.generation ||
        existing.current.keyId !== current.keyId ||
        existing.current.slot !== current.slot ||
        existing.current.fingerprint !== current.fingerprint
      ) {
        throw new Error('lookup_hmac_key_state_initialization_conflict');
      }
      return existing;
    }
    const now = this.now();
    const inserted = await this.database
      .prepare(
        `INSERT INTO control_key_states (
           environment_id, record_kind, state_key, normalization_version,
           key_generation, key_id, slot, key_fingerprint,
           state, write_mode, row_count, payload_json, updated_at
         ) VALUES (?, 'lookup_hmac_state', 'singleton', 1, ?, ?, ?, ?, 'stable', 'current_only', 1, '{"stateRevision":1}', ?)
         ON CONFLICT(environment_id, record_kind, state_key) DO NOTHING`
      )
      .bind(
        environmentId,
        current.generation,
        current.keyId,
        current.slot,
        current.fingerprint,
        now
      )
      .run();
    const created = await this.get(environmentId);
    if (!created) throw new Error('lookup_hmac_key_state_initialization_failed');
    if ((inserted.meta.changes ?? 0) !== 1) {
      if (
        created.current.generation !== current.generation ||
        created.current.keyId !== current.keyId ||
        created.current.slot !== current.slot ||
        created.current.fingerprint !== current.fingerprint
      ) {
        throw new Error('lookup_hmac_key_state_initialization_conflict');
      }
    }
    return created;
  }

  async get(environmentId: string): Promise<ControlLookupHmacKeyStateView | null> {
    const row = await this.database
      .prepare(
        `SELECT row_count, payload_json,
                state AS rotation_state, write_mode,
                key_generation AS current_key_generation,
                key_id AS current_key_id,
                slot AS current_key_slot,
                key_fingerprint AS current_key_fingerprint,
                secondary_key_generation AS previous_key_generation,
                secondary_key_id AS previous_key_id,
                secondary_slot AS previous_key_slot,
                secondary_key_fingerprint AS previous_key_fingerprint,
                operation_id, updated_at
           FROM control_key_states
          WHERE environment_id = ?
            AND record_kind = 'lookup_hmac_state'
            AND state_key = 'singleton'`
      )
      .bind(environmentId)
      .first<RawStateRow>();
    return row ? view(row) : null;
  }

  async getRotation(
    environmentId: string,
    operationIdValue: string
  ): Promise<ControlLookupHmacRotationView | null> {
    const operationId = boundedId(operationIdValue, 'invalid_lookup_hmac_operation');
    return this.rotationByOperation(environmentId, operationId);
  }

  async start(
    environmentId: string,
    input: ControlLookupHmacRotationStartRequest
  ): Promise<ControlLookupHmacRotationView> {
    const candidate = validateLookupHmacKeyMetadata(input.candidate);
    const idempotencyKey = boundedId(input.idempotencyKey, 'invalid_lookup_hmac_idempotency_key');
    const ownerId = boundedId(input.ownerId, 'invalid_lookup_hmac_owner');
    const operationId = `hmac-${(await sha256(`${environmentId}\0${idempotencyKey}`)).slice(0, 32)}`;
    const existing = await this.rotationByOperation(environmentId, operationId);
    if (existing) {
      if (!sameMetadata(existing.candidate, candidate)) {
        throw new Error('lookup_hmac_rotation_idempotency_conflict');
      }
      return this.resumeSetupTransition(environmentId, existing, ownerId);
    }
    await this.assertNoActiveDisasterRecovery(environmentId);
    const state = await this.get(environmentId);
    if (!state) throw new Error('lookup_hmac_key_state_not_found');
    if (
      state.rotationState !== 'stable' ||
      state.writeMode !== 'current_only' ||
      state.previous !== null ||
      state.operationId !== null
    ) {
      throw new Error('lookup_hmac_rotation_active');
    }
    if (
      candidate.generation !== state.current.generation + 1 ||
      candidate.keyId === state.current.keyId ||
      candidate.slot === state.current.slot ||
      candidate.fingerprint === state.current.fingerprint
    ) {
      throw new Error('invalid_lookup_hmac_rotation_candidate');
    }
    const now = this.now();
    const lease = await this.database
      .prepare(
        `SELECT operation_id, fencing_token, lease_expires_at, mutation_started
           FROM control_leases
          WHERE environment_id = ?
            AND lease_kind = 'directory_rewrite'
            AND lease_key = 'singleton'`
      )
      .bind(environmentId)
      .first<{
        operation_id: string;
        fencing_token: number;
        lease_expires_at: number;
        mutation_started: number;
      }>();
    if (lease && (lease.mutation_started === 1 || lease.lease_expires_at > now)) {
      throw new Error('directory_rewrite_lease_active');
    }
    const fencingToken = nextDirectoryRewriteFencingToken({
      current: lease
        ? {
            operationId: lease.operation_id,
            fencingToken: lease.fencing_token,
            leaseExpiresAt: lease.lease_expires_at,
            mutationStarted: lease.mutation_started === 1,
          }
        : null,
      nextOperationId: operationId,
      now,
    });
    const initialRotationPayload = JSON.stringify({
      authoritativeCheckpoint: {},
      verificationResult: null,
      verificationAttemptCount: 0,
    });
    const results = await this.database.batch([
      this.database
        .prepare(
          `INSERT INTO control_operations (
             operation_id, environment_id, operation_kind, idempotency_key, status,
             requested_by_type, attempt_count, created_at, started_at, updated_at
           ) VALUES (?, ?, 'hmac_reindex', ?, 'running', 'admin', 1, ?, ?, ?)
           ON CONFLICT(operation_id) DO NOTHING`
        )
        .bind(operationId, environmentId, idempotencyKey, now, now, now),
      this.database
        .prepare(
          `INSERT INTO control_key_states (
             environment_id, record_kind, state_key, operation_id, normalization_version,
             key_generation, key_id, slot, key_fingerprint,
             secondary_key_generation, secondary_key_id, secondary_slot, secondary_key_fingerprint,
             state, payload_json, updated_at
           )
           SELECT state.environment_id, 'lookup_hmac_rotation', ?, ?, 1,
                  state.key_generation, state.key_id, state.slot, state.key_fingerprint,
                  ?, ?, ?, ?, 'distributing', ?, ?
             FROM control_key_states state
            WHERE state.environment_id = ?
              AND state.record_kind = 'lookup_hmac_state'
              AND state.state_key = 'singleton'
              AND state.state = 'stable'
              AND state.write_mode = 'current_only'
              AND state.secondary_key_generation IS NULL
              AND (state.operation_id IS NULL OR state.operation_id LIKE 'op_key_init_%')
              AND NOT EXISTS (
                SELECT 1 FROM control_key_states active_rot
                 WHERE active_rot.environment_id = state.environment_id
                   AND active_rot.record_kind = 'lookup_hmac_rotation'
                   AND active_rot.state NOT IN ('complete', 'blocked')
              )
              AND NOT EXISTS (
                SELECT 1 FROM control_disaster_recovery_operations dr
                 WHERE dr.environment_id = state.environment_id
                   AND dr.state NOT IN ('completed', 'canceled', 'rolled_back')
              )
           ON CONFLICT(environment_id, record_kind, state_key) DO NOTHING`
        )
        .bind(
          operationId,
          operationId,
          candidate.generation,
          candidate.keyId,
          candidate.slot,
          candidate.fingerprint,
          initialRotationPayload,
          now,
          environmentId
        ),
      this.database
        .prepare(
          `INSERT INTO control_leases (
             environment_id, lease_kind, lease_key, owner_id, operation_id,
             operation_kind, fencing_token, checkpoint_json, lease_expires_at,
             mutation_started, updated_at
           )
           SELECT ?, 'directory_rewrite', 'singleton', ?, ?, 'hmac_reindex', ?, '{}', ?, 0, ?
            WHERE EXISTS (
              SELECT 1 FROM control_key_states
               WHERE environment_id = ?
                 AND record_kind = 'lookup_hmac_rotation'
                 AND state_key = ?
                 AND state = 'distributing'
            )
           ON CONFLICT(environment_id, lease_kind, lease_key) DO NOTHING`
        )
        .bind(
          environmentId,
          ownerId,
          operationId,
          fencingToken,
          now + SETUP_TRANSITION_LEASE_SECONDS,
          now,
          environmentId,
          operationId
        ),
      this.database
        .prepare(
          `UPDATE control_leases
              SET operation_id = ?, operation_kind = 'hmac_reindex', owner_id = ?,
                  fencing_token = ?, checkpoint_json = '{}', lease_expires_at = ?,
                  mutation_started = 0, rollback_verified_at = NULL, updated_at = ?
            WHERE environment_id = ?
              AND lease_kind = 'directory_rewrite'
              AND lease_key = 'singleton'
              AND operation_id <> ?
              AND mutation_started = 0
              AND lease_expires_at <= ?
              AND EXISTS (
                SELECT 1 FROM control_key_states
                 WHERE environment_id = ?
                   AND record_kind = 'lookup_hmac_rotation'
                   AND state_key = ?
                   AND state = 'distributing'
              )`
        )
        .bind(
          operationId,
          ownerId,
          fencingToken,
          now + SETUP_TRANSITION_LEASE_SECONDS,
          now,
          environmentId,
          operationId,
          now,
          environmentId,
          operationId
        ),
      this.database
        .prepare(
          `DELETE FROM control_key_states
            WHERE environment_id = ?
              AND record_kind = 'lookup_hmac_rotation'
              AND state_key = ?
              AND NOT EXISTS (
                SELECT 1 FROM control_leases
                 WHERE environment_id = ?
                   AND lease_kind = 'directory_rewrite'
                   AND lease_key = 'singleton'
                   AND operation_id = ?
                   AND owner_id = ?
                   AND fencing_token = ?
                   AND lease_expires_at > ?
              )`
        )
        .bind(environmentId, operationId, environmentId, operationId, ownerId, fencingToken, now),
      this.database
        .prepare(
          `DELETE FROM control_operations
            WHERE environment_id = ? AND operation_id = ?
              AND NOT EXISTS (
                SELECT 1 FROM control_key_states
                 WHERE environment_id = ?
                   AND record_kind = 'lookup_hmac_rotation'
                   AND state_key = ?
              )`
        )
        .bind(environmentId, operationId, environmentId, operationId),
    ]);
    const insertedRotation = changes(results[1]);
    const acquiredLease = changes(results[2]) + changes(results[3]);
    if (insertedRotation !== 1 || acquiredLease !== 1) {
      await this.assertNoActiveDisasterRecovery(environmentId);
      throw new Error('directory_rewrite_lease_active');
    }
    return this.requiredRotation(environmentId, operationId);
  }

  async activate(
    environmentId: string,
    input: ControlLookupHmacRotationMutationRequest
  ): Promise<ControlLookupHmacRotationView> {
    await this.assertNoActiveDisasterRecovery(environmentId);
    return this.transitionWithKeyState(
      environmentId,
      input,
      'distributing',
      'activation_dual_write',
      'activation_dual_write',
      'dual_write',
      true,
      // The lease outlives the dual-write dwell, so the generation can be observed after it.
      SETUP_TRANSITION_LEASE_SECONDS + LOOKUP_HMAC_DUAL_WRITE_MIN_SECONDS
    );
  }

  async observeGeneration(
    environmentId: string,
    input: ControlLookupHmacRotationMutationRequest
  ): Promise<ControlLookupHmacRotationView> {
    await this.snapshotAuthoritativeSources(environmentId, input);
    return this.transitionWithKeyState(
      environmentId,
      input,
      'activation_dual_write',
      'dual_read',
      'dual_read',
      'current_only',
      true
    );
  }

  async claimNext(
    environmentId: string,
    ownerIdValue: string
  ): Promise<ControlLookupHmacRotationView | null> {
    const ownerId = boundedId(ownerIdValue, 'invalid_lookup_hmac_owner');
    const candidate = await this.database
      .prepare(
        `SELECT rotation.operation_id
           FROM control_key_states rotation
           JOIN control_leases lease
             ON lease.environment_id = rotation.environment_id
            AND lease.lease_kind = 'directory_rewrite'
            AND lease.lease_key = 'singleton'
            AND lease.operation_id = rotation.operation_id
          WHERE rotation.environment_id = ?
            AND rotation.record_kind = 'lookup_hmac_rotation'
            AND rotation.state IN ('dual_read', 'reindexing', 'verifying', 'grace')
            AND (lease.owner_id = ? OR lease.lease_expires_at <= ?)
          ORDER BY rotation.updated_at, rotation.operation_id LIMIT 1`
      )
      .bind(environmentId, ownerId, this.now())
      .first<{ operation_id: string }>();
    if (!candidate) return null;
    const current = await this.requiredRotation(environmentId, candidate.operation_id);
    const now = this.now();
    if (
      current.ownerId === ownerId &&
      current.leaseExpiresAt !== null &&
      current.leaseExpiresAt > now
    ) {
      return current;
    }
    const nextToken = nextDirectoryRewriteFencingToken({
      current: {
        operationId: current.operationId,
        fencingToken: current.fencingToken,
        leaseExpiresAt: current.leaseExpiresAt ?? 0,
        mutationStarted: current.mutationStarted,
      },
      nextOperationId: current.operationId,
      now,
    });
    const leaseStatement = this.database
      .prepare(
        `UPDATE control_leases
            SET owner_id = ?, fencing_token = ?, lease_expires_at = ?, updated_at = ?
          WHERE environment_id = ?
            AND lease_kind = 'directory_rewrite'
            AND lease_key = 'singleton'
            AND operation_id = ?
            AND (owner_id = ? OR lease_expires_at <= ?)`
      )
      .bind(
        ownerId,
        nextToken,
        now + SCHEDULED_REWRITE_LEASE_SECONDS,
        now,
        environmentId,
        current.operationId,
        ownerId,
        now
      );
    const transitionStatements = ['dual_read', 'reindexing'].includes(current.state)
      ? [
          this.database
            .prepare(
              `UPDATE control_key_states
                  SET state = 'reindexing', updated_at = ?
                WHERE environment_id = ?
                  AND record_kind = 'lookup_hmac_rotation'
                  AND state_key = ?
                  AND state IN ('dual_read', 'reindexing')
                  AND EXISTS (
                    SELECT 1 FROM control_leases lease
                     WHERE lease.environment_id = ?
                       AND lease.lease_kind = 'directory_rewrite'
                       AND lease.lease_key = 'singleton'
                       AND lease.operation_id = ?
                       AND lease.owner_id = ?
                       AND lease.fencing_token = ?
                       AND lease.lease_expires_at > ?
                       AND lease.mutation_started = 1
                  )`
            )
            .bind(
              now,
              environmentId,
              current.operationId,
              environmentId,
              current.operationId,
              ownerId,
              nextToken,
              now
            ),
          this.database
            .prepare(
              `UPDATE control_key_states
                  SET state = 'reindexing',
                      row_count = COALESCE(row_count, 1) + 1,
                      payload_json = '{"stateRevision":' || CAST(COALESCE(row_count, 1) + 1 AS TEXT) || '}',
                      updated_at = ?
                WHERE environment_id = ?
                  AND record_kind = 'lookup_hmac_state'
                  AND state_key = 'singleton'
                  AND operation_id = ?
                  AND state IN ('dual_read', 'reindexing')
                  AND EXISTS (
                    SELECT 1 FROM control_leases lease
                     WHERE lease.environment_id = ?
                       AND lease.lease_kind = 'directory_rewrite'
                       AND lease.lease_key = 'singleton'
                       AND lease.operation_id = ?
                       AND lease.owner_id = ?
                       AND lease.fencing_token = ?
                       AND lease.lease_expires_at > ?
                       AND lease.mutation_started = 1
                  )`
            )
            .bind(
              now,
              environmentId,
              current.operationId,
              environmentId,
              current.operationId,
              ownerId,
              nextToken,
              now
            ),
        ]
      : [];
    const results = await this.database.batch([leaseStatement, ...transitionStatements]);
    if (results.some((item) => changes(item) !== 1)) {
      throw new Error('lookup_hmac_rotation_stale_lease');
    }
    return this.requiredRotation(environmentId, current.operationId);
  }

  async checkpoint(
    environmentId: string,
    input: ControlLookupHmacRotationCheckpointRequest
  ): Promise<ControlLookupHmacRotationView> {
    const operationId = boundedId(input.operationId, 'invalid_lookup_hmac_operation');
    const ownerId = boundedId(input.ownerId, 'invalid_lookup_hmac_owner');
    const fencingToken = positiveInteger(input.fencingToken, 'invalid_lookup_hmac_fencing_token');
    const sourceRowCount = nonNegativeInteger(
      input.sourceRowCount,
      'invalid_lookup_hmac_row_count'
    );
    const checkpoint = checkpointJson(input.checkpoint);
    const now = this.now();
    const rawRow = await this.rawRotationByOperation(environmentId, operationId);
    if (!rawRow) throw new Error('lookup_hmac_rotation_not_found');
    const existing = rotationView(rawRow);
    if (JSON.stringify(existing.checkpoint) === checkpoint) {
      if (existing.sourceRowCount !== sourceRowCount) {
        throw new Error('lookup_hmac_rotation_checkpoint_conflict');
      }
      if (
        existing.state !== 'reindexing' ||
        existing.ownerId !== ownerId ||
        existing.fencingToken !== fencingToken ||
        existing.leaseExpiresAt === null ||
        existing.leaseExpiresAt <= now
      ) {
        throw new Error('lookup_hmac_rotation_stale_lease');
      }
      return existing;
    }
    if (existing.sourceRowCount !== null && sourceRowCount < existing.sourceRowCount) {
      throw new Error('lookup_hmac_rotation_checkpoint_regression');
    }
    const existingPayload = parseRotationPayload(rawRow.payload_json);
    const nextPayloadJson = JSON.stringify({
      authoritativeCheckpoint: JSON.parse(checkpoint) as Record<string, unknown>,
      verificationResult: existingPayload.verificationResult,
      verificationAttemptCount: existingPayload.verificationAttemptCount,
    });
    const results = await this.database.batch([
      this.database
        .prepare(
          `UPDATE control_key_states
              SET payload_json = ?, row_count = ?, updated_at = ?
            WHERE environment_id = ?
              AND record_kind = 'lookup_hmac_rotation'
              AND state_key = ?
              AND state = 'reindexing'
              AND payload_json = ?
              AND EXISTS (
                SELECT 1 FROM control_leases lease
                 WHERE lease.environment_id = ?
                   AND lease.lease_kind = 'directory_rewrite'
                   AND lease.lease_key = 'singleton'
                   AND lease.operation_id = ?
                   AND lease.owner_id = ?
                   AND lease.fencing_token = ?
                   AND lease.lease_expires_at > ?
                   AND lease.mutation_started = 1
              )`
        )
        .bind(
          nextPayloadJson,
          sourceRowCount,
          now,
          environmentId,
          operationId,
          rawRow.payload_json,
          environmentId,
          operationId,
          ownerId,
          fencingToken,
          now
        ),
      this.database
        .prepare(
          `UPDATE control_leases
              SET checkpoint_json = ?, lease_expires_at = ?, updated_at = ?
            WHERE environment_id = ?
              AND lease_kind = 'directory_rewrite'
              AND lease_key = 'singleton'
              AND operation_id = ?
              AND owner_id = ?
              AND fencing_token = ?
              AND lease_expires_at > ?
              AND mutation_started = 1`
        )
        .bind(
          checkpoint,
          now + SCHEDULED_REWRITE_LEASE_SECONDS,
          now,
          environmentId,
          operationId,
          ownerId,
          fencingToken,
          now
        ),
    ]);
    if (results.some((item) => changes(item) !== 1)) {
      throw new Error('lookup_hmac_rotation_stale_lease');
    }
    return this.requiredRotation(environmentId, operationId);
  }

  async getNextSource(
    environmentId: string,
    input: ControlLookupHmacRotationMutationRequest
  ): Promise<ControlLookupHmacRotationSourceShardView | null> {
    const operationId = boundedId(input.operationId, 'invalid_lookup_hmac_operation');
    await this.requireActiveLease(environmentId, input, 'reindexing');
    const row = await this.database
      .prepare(
        `SELECT state_key, operation_id, source_kind, data_role, shard_id, binding_ref,
                state, row_count, completed_at, payload_json, updated_at
           FROM control_key_states
          WHERE environment_id = ?
            AND record_kind = 'lookup_hmac_rotation_source'
            AND operation_id = ?
            AND state IN ('pending', 'processing')
          ORDER BY CASE source_kind
                     WHEN 'account_id' THEN 1
                     WHEN 'email_exact' THEN 2
                     WHEN 'external_subject' THEN 3
                   END,
                   shard_id
          LIMIT 1`
      )
      .bind(environmentId, operationId)
      .first<RawRotationSourceRow>();
    return row ? rotationSourceView(row) : null;
  }

  async checkpointSource(
    environmentId: string,
    input: ControlLookupHmacRotationSourceCheckpointRequest
  ): Promise<ControlLookupHmacRotationSourceShardView> {
    const operationId = boundedId(input.operationId, 'invalid_lookup_hmac_operation');
    const ownerId = boundedId(input.ownerId, 'invalid_lookup_hmac_owner');
    const fencingToken = positiveInteger(input.fencingToken, 'invalid_lookup_hmac_fencing_token');
    const sourceKind = sourceKindValue(input.sourceKind);
    const shardId = boundedId(input.shardId, 'invalid_lookup_hmac_source_shard');
    const cursor = checkpointJson(input.cursor);
    const sourceRowCount = nonNegativeInteger(
      input.sourceRowCount,
      'invalid_lookup_hmac_row_count'
    );
    if (typeof input.complete !== 'boolean') {
      throw new Error('invalid_lookup_hmac_source_checkpoint');
    }
    const now = this.now();
    await this.requireActiveLease(environmentId, input, 'reindexing');
    const stateKey = `${operationId}:${sourceKind}:${shardId}`;
    const rawSource = await this.rawSource(environmentId, stateKey);
    if (!rawSource) throw new Error('lookup_hmac_rotation_source_not_found');
    const existing = rotationSourceView(rawSource);
    const nextState = input.complete ? 'complete' : 'processing';
    if (
      existing.state === nextState &&
      JSON.stringify(existing.cursor) === cursor &&
      existing.sourceRowCount === sourceRowCount
    ) {
      return existing;
    }
    if (existing.state === 'complete') throw new Error('lookup_hmac_source_already_complete');
    if (sourceRowCount < existing.sourceRowCount) {
      throw new Error('lookup_hmac_rotation_checkpoint_regression');
    }
    const rawRotation = await this.rawRotationByOperation(environmentId, operationId);
    if (!rawRotation) throw new Error('lookup_hmac_rotation_not_found');
    const existingRotationPayload = parseRotationPayload(rawRotation.payload_json);
    const nextSourcePayloadJson = JSON.stringify({
      routeGeneration: existing.routeGeneration,
      cutoffAt: existing.cutoffAt,
      cursor: JSON.parse(cursor) as Record<string, unknown>,
      lastErrorCode: null,
    });
    const nextRotationPayloadJson = JSON.stringify({
      authoritativeCheckpoint: { sourceKind, shardId },
      verificationResult: existingRotationPayload.verificationResult,
      verificationAttemptCount: existingRotationPayload.verificationAttemptCount,
    });
    const results = await this.database.batch([
      this.database
        .prepare(
          `UPDATE control_key_states
              SET state = ?, payload_json = ?, row_count = ?,
                  completed_at = CASE WHEN ? = 1 THEN ? ELSE NULL END,
                  updated_at = ?
            WHERE environment_id = ?
              AND record_kind = 'lookup_hmac_rotation_source'
              AND state_key = ?
              AND state IN ('pending', 'processing')
              AND payload_json = ?
              AND EXISTS (
                SELECT 1 FROM control_leases lease
                 WHERE lease.environment_id = ?
                   AND lease.lease_kind = 'directory_rewrite'
                   AND lease.lease_key = 'singleton'
                   AND lease.operation_id = ?
                   AND lease.owner_id = ?
                   AND lease.fencing_token = ?
                   AND lease.lease_expires_at > ?
                   AND lease.mutation_started = 1
              )`
        )
        .bind(
          nextState,
          nextSourcePayloadJson,
          sourceRowCount,
          input.complete ? 1 : 0,
          now,
          now,
          environmentId,
          stateKey,
          rawSource.payload_json,
          environmentId,
          operationId,
          ownerId,
          fencingToken,
          now
        ),
      this.database
        .prepare(
          `UPDATE control_key_states
              SET row_count = (
                    SELECT COALESCE(SUM(source.row_count), 0)
                      FROM control_key_states source
                     WHERE source.environment_id = ?
                       AND source.record_kind = 'lookup_hmac_rotation_source'
                       AND source.operation_id = ?
                  ),
                  payload_json = ?,
                  updated_at = ?
            WHERE environment_id = ?
              AND record_kind = 'lookup_hmac_rotation'
              AND state_key = ?
              AND state = 'reindexing'
              AND payload_json = ?`
        )
        .bind(
          environmentId,
          operationId,
          nextRotationPayloadJson,
          now,
          environmentId,
          operationId,
          rawRotation.payload_json
        ),
      this.database
        .prepare(
          `UPDATE control_leases
              SET checkpoint_json = ?, lease_expires_at = ?, updated_at = ?
            WHERE environment_id = ?
              AND lease_kind = 'directory_rewrite'
              AND lease_key = 'singleton'
              AND operation_id = ?
              AND owner_id = ?
              AND fencing_token = ?
              AND lease_expires_at > ?
              AND mutation_started = 1`
        )
        .bind(
          JSON.stringify({ sourceKind, shardId }),
          now + SCHEDULED_REWRITE_LEASE_SECONDS,
          now,
          environmentId,
          operationId,
          ownerId,
          fencingToken,
          now
        ),
    ]);
    if (results.some((item) => changes(item) !== 1)) {
      throw new Error('lookup_hmac_rotation_stale_lease');
    }
    return this.requiredSource(environmentId, operationId, sourceKind, shardId);
  }

  async beginVerification(
    environmentId: string,
    input: ControlLookupHmacRotationMutationRequest
  ): Promise<ControlLookupHmacRotationView> {
    const operationId = boundedId(input.operationId, 'invalid_lookup_hmac_operation');
    const existing = await this.requiredRotation(environmentId, operationId);
    if (existing.state === 'verifying') {
      await this.requireActiveLease(environmentId, input, 'verifying');
      return existing;
    }
    await this.requireActiveLease(environmentId, input, 'reindexing');
    const incomplete = await this.database
      .prepare(
        `SELECT COUNT(*) AS count
           FROM control_key_states
          WHERE environment_id = ?
            AND record_kind = 'lookup_hmac_rotation_source'
            AND operation_id = ?
            AND state <> 'complete'`
      )
      .bind(environmentId, operationId)
      .first<{ count: number }>();
    if (
      !incomplete ||
      nonNegativeInteger(incomplete.count, 'lookup_hmac_source_count_invalid') > 0
    ) {
      throw new Error('lookup_hmac_sources_incomplete');
    }
    const now = this.now();
    const initialShardPayload = JSON.stringify({
      cursor: {},
      currentRowsValid: true,
      reservationsValid: true,
      routeReferencesValid: true,
      lastErrorCode: null,
    });
    await this.database
      .prepare(
        `INSERT INTO control_key_states (
           environment_id, record_kind, state_key, operation_id, shard_id, binding_ref,
           state, row_count, payload_json, updated_at
         )
         SELECT environment_id, 'lookup_hmac_verification_shard',
                ? || ':' || lookup_shard_id, ?, lookup_shard_id, binding_ref,
                'pending', 0, ?, ?
           FROM control_lookup_shards
          WHERE environment_id = ? AND status = 'active'
         ON CONFLICT(environment_id, record_kind, state_key) DO NOTHING`
      )
      .bind(operationId, operationId, initialShardPayload, now, environmentId)
      .run();
    const verificationShards = await this.database
      .prepare(
        `SELECT COUNT(*) AS count
           FROM control_key_states
          WHERE environment_id = ?
            AND record_kind = 'lookup_hmac_verification_shard'
            AND operation_id = ?`
      )
      .bind(environmentId, operationId)
      .first<{ count: number }>();
    if (
      !verificationShards ||
      nonNegativeInteger(verificationShards.count, 'lookup_hmac_verification_shard_count_invalid') <
        1
    ) {
      throw new Error('lookup_hmac_verification_shards_unavailable');
    }
    return this.transitionWithKeyState(
      environmentId,
      input,
      'reindexing',
      'verifying',
      'verifying',
      'current_only',
      true,
      SCHEDULED_REWRITE_LEASE_SECONDS
    );
  }

  async getNextVerificationShard(
    environmentId: string,
    input: ControlLookupHmacRotationMutationRequest
  ): Promise<ControlLookupHmacRotationVerificationShardView | null> {
    const operationId = boundedId(input.operationId, 'invalid_lookup_hmac_operation');
    await this.requireActiveLease(environmentId, input, 'verifying');
    const row = await this.database
      .prepare(
        `SELECT state_key, operation_id, shard_id, binding_ref, state, row_count,
                completed_at, payload_json, updated_at
           FROM control_key_states
          WHERE environment_id = ?
            AND record_kind = 'lookup_hmac_verification_shard'
            AND operation_id = ?
            AND state IN ('pending', 'processing')
          ORDER BY shard_id LIMIT 1`
      )
      .bind(environmentId, operationId)
      .first<RawRotationVerificationShardRow>();
    return row ? rotationVerificationShardView(row) : null;
  }

  async checkpointVerificationShard(
    environmentId: string,
    input: ControlLookupHmacRotationVerificationShardCheckpointRequest
  ): Promise<ControlLookupHmacRotationVerificationShardView> {
    const operationId = boundedId(input.operationId, 'invalid_lookup_hmac_operation');
    const lookupShardId = boundedId(input.lookupShardId, 'invalid_lookup_hmac_verification_shard');
    const encodedCursor = checkpointJson(input.cursor);
    const currentRowCount = nonNegativeInteger(
      input.currentRowCount,
      'invalid_lookup_hmac_current_row_count'
    );
    const result = verificationShardResult(input.result);
    if (typeof input.complete !== 'boolean') {
      throw new Error('invalid_lookup_hmac_verification_checkpoint');
    }
    await this.requireActiveLease(environmentId, input, 'verifying');
    const stateKey = `${operationId}:${lookupShardId}`;
    const rawShard = await this.rawVerificationShard(environmentId, stateKey);
    if (!rawShard) throw new Error('lookup_hmac_verification_shard_not_found');
    const existing = rotationVerificationShardView(rawShard);
    const nextState = input.complete ? 'complete' : 'processing';
    if (
      existing.state === nextState &&
      JSON.stringify(existing.cursor) === encodedCursor &&
      existing.currentRowCount === currentRowCount &&
      existing.currentRowsValid === result.currentRowsValid &&
      existing.reservationsValid === result.reservationsValid &&
      existing.routeReferencesValid === result.routeReferencesValid
    ) {
      return existing;
    }
    if (existing.state === 'complete') {
      throw new Error('lookup_hmac_verification_shard_already_complete');
    }
    if (currentRowCount < existing.currentRowCount) {
      throw new Error('lookup_hmac_rotation_checkpoint_regression');
    }
    const now = this.now();
    const nextPayloadJson = JSON.stringify({
      cursor: JSON.parse(encodedCursor) as Record<string, unknown>,
      currentRowsValid: result.currentRowsValid,
      reservationsValid: result.reservationsValid,
      routeReferencesValid: result.routeReferencesValid,
      lastErrorCode: null,
    });
    const results = await this.database.batch([
      this.database
        .prepare(
          `UPDATE control_key_states
              SET state = ?, payload_json = ?, row_count = ?,
                  completed_at = CASE WHEN ? = 1 THEN ? ELSE NULL END,
                  updated_at = ?
            WHERE environment_id = ?
              AND record_kind = 'lookup_hmac_verification_shard'
              AND state_key = ?
              AND state IN ('pending', 'processing')
              AND payload_json = ?
              AND EXISTS (
                SELECT 1 FROM control_leases lease
                 WHERE lease.environment_id = ?
                   AND lease.lease_kind = 'directory_rewrite'
                   AND lease.lease_key = 'singleton'
                   AND lease.operation_id = ?
                   AND lease.owner_id = ?
                   AND lease.fencing_token = ?
                   AND lease.lease_expires_at > ?
                   AND lease.mutation_started = 1
              )`
        )
        .bind(
          nextState,
          nextPayloadJson,
          currentRowCount,
          input.complete ? 1 : 0,
          now,
          now,
          environmentId,
          stateKey,
          rawShard.payload_json,
          environmentId,
          operationId,
          input.ownerId,
          input.fencingToken,
          now
        ),
      this.database
        .prepare(
          `UPDATE control_leases
              SET checkpoint_json = ?, lease_expires_at = ?, updated_at = ?
            WHERE environment_id = ?
              AND lease_kind = 'directory_rewrite'
              AND lease_key = 'singleton'
              AND operation_id = ?
              AND owner_id = ?
              AND fencing_token = ?
              AND lease_expires_at > ?
              AND mutation_started = 1`
        )
        .bind(
          JSON.stringify({ verificationShardId: lookupShardId }),
          now + SCHEDULED_REWRITE_LEASE_SECONDS,
          now,
          environmentId,
          operationId,
          input.ownerId,
          input.fencingToken,
          now
        ),
    ]);
    if (results.some((item) => changes(item) !== 1)) {
      throw new Error('lookup_hmac_rotation_stale_lease');
    }
    return this.requiredVerificationShard(environmentId, operationId, lookupShardId);
  }

  async recordVerification(
    environmentId: string,
    input: ControlLookupHmacRotationVerificationRequest
  ): Promise<ControlLookupHmacRotationView> {
    const operationId = boundedId(input.operationId, 'invalid_lookup_hmac_operation');
    const currentRowCount = nonNegativeInteger(
      input.currentRowCount,
      'invalid_lookup_hmac_current_row_count'
    );
    const result = verificationResult(input.result);
    const rawRotation = await this.rawRotationByOperation(environmentId, operationId);
    if (!rawRotation) throw new Error('lookup_hmac_rotation_not_found');
    const existing = rotationView(rawRotation);
    await this.requireActiveLease(environmentId, input, 'verifying');
    const aggregate = await this.verificationAggregate(environmentId, operationId);
    const authoritativeResult = aggregate.result;
    if (
      currentRowCount !== aggregate.currentRowCount ||
      Object.keys(authoritativeResult).some(
        (key) =>
          result[key as keyof typeof result] !==
          authoritativeResult[key as keyof typeof authoritativeResult]
      )
    ) {
      throw new Error('lookup_hmac_verification_evidence_mismatch');
    }
    const sourceRowCount = existing.sourceRowCount ?? 0;
    const passed =
      Object.values(result).every((value) => value) && currentRowCount >= sourceRowCount;
    const attempt = existing.verificationAttemptCount + 1;
    if (attempt > 3) throw new Error('lookup_hmac_verification_attempt_limit');
    const now = this.now();
    const nextState = passed ? 'grace' : attempt >= 3 ? 'blocked' : 'reindexing';
    const graceExpiresAt = passed ? now + 7 * 24 * 60 * 60 : null;
    const nextRotationPayloadJson = JSON.stringify({
      authoritativeCheckpoint: existing.checkpoint,
      verificationResult: result,
      verificationAttemptCount: attempt,
    });
    const statements = [
      this.database
        .prepare(
          `UPDATE control_key_states
              SET state = ?,
                  secondary_row_count = ?,
                  payload_json = ?,
                  grace_expires_at = ?,
                  updated_at = ?
            WHERE environment_id = ?
              AND record_kind = 'lookup_hmac_rotation'
              AND state_key = ?
              AND state = 'verifying'
              AND payload_json = ?`
        )
        .bind(
          nextState,
          currentRowCount,
          nextRotationPayloadJson,
          graceExpiresAt,
          now,
          environmentId,
          operationId,
          rawRotation.payload_json
        ),
      this.database
        .prepare(
          `UPDATE control_key_states
              SET state = ?,
                  row_count = COALESCE(row_count, 1) + 1,
                  grace_expires_at = ?,
                  updated_at = ?
            WHERE environment_id = ?
              AND record_kind = 'lookup_hmac_state'
              AND state_key = 'singleton'
              AND operation_id = ?
              AND state = 'verifying'`
        )
        .bind(nextState, graceExpiresAt, now, environmentId, operationId),
      this.database
        .prepare(
          `UPDATE control_leases
              SET lease_expires_at = ?, updated_at = ?
            WHERE environment_id = ?
              AND lease_kind = 'directory_rewrite'
              AND lease_key = 'singleton'
              AND operation_id = ?
              AND owner_id = ?
              AND fencing_token = ?
              AND lease_expires_at > ?
              AND mutation_started = 1`
        )
        .bind(
          now + SCHEDULED_REWRITE_LEASE_SECONDS,
          now,
          environmentId,
          operationId,
          input.ownerId,
          input.fencingToken,
          now
        ),
    ];
    if (!passed && attempt < 3) {
      const sourceRows = await this.database
        .prepare(
          `SELECT state_key, operation_id, source_kind, data_role, shard_id, binding_ref,
                  state, row_count, completed_at, payload_json, updated_at
             FROM control_key_states
            WHERE environment_id = ?
              AND record_kind = 'lookup_hmac_rotation_source'
              AND operation_id = ?`
        )
        .bind(environmentId, operationId)
        .all<RawRotationSourceRow>();
      for (const rawSource of sourceRows.results) {
        const parsedSource = rotationSourceView(rawSource);
        const resetPayloadJson = JSON.stringify({
          routeGeneration: parsedSource.routeGeneration,
          cutoffAt: parsedSource.cutoffAt,
          cursor: {},
          lastErrorCode: null,
        });
        statements.push(
          this.database
            .prepare(
              `UPDATE control_key_states
                  SET state = 'pending',
                      payload_json = ?,
                      row_count = 0,
                      completed_at = NULL,
                      updated_at = ?
                WHERE environment_id = ?
                  AND record_kind = 'lookup_hmac_rotation_source'
                  AND state_key = ?`
            )
            .bind(resetPayloadJson, now, environmentId, rawSource.state_key)
        );
      }
      statements.push(
        this.database
          .prepare(
            `DELETE FROM control_key_states
              WHERE environment_id = ?
                AND record_kind = 'lookup_hmac_verification_shard'
                AND operation_id = ?`
          )
          .bind(environmentId, operationId)
      );
    }
    const results = await this.database.batch(statements);
    if (results.slice(0, 3).some((item) => changes(item) !== 1)) {
      throw new Error('lookup_hmac_rotation_stale_lease');
    }
    return this.requiredRotation(environmentId, operationId);
  }

  async finalizeVerification(
    environmentId: string,
    input: ControlLookupHmacRotationMutationRequest
  ): Promise<ControlLookupHmacRotationView> {
    const operationId = boundedId(input.operationId, 'invalid_lookup_hmac_operation');
    await this.requireActiveLease(environmentId, input, 'verifying');
    const aggregate = await this.verificationAggregate(environmentId, operationId);
    return this.recordVerification(environmentId, {
      ...input,
      currentRowCount: aggregate.currentRowCount,
      result: aggregate.result,
    });
  }

  async completeGrace(
    environmentId: string,
    input: ControlLookupHmacRotationMutationRequest
  ): Promise<ControlLookupHmacRotationView> {
    const operationId = boundedId(input.operationId, 'invalid_lookup_hmac_operation');
    const existing = await this.requiredRotation(environmentId, operationId);
    if (existing.state === 'complete') {
      const keyState = await this.get(environmentId);
      if (
        !keyState ||
        keyState.rotationState !== 'stable' ||
        keyState.writeMode !== 'current_only' ||
        keyState.previous !== null ||
        keyState.operationId !== null ||
        !sameMetadata(keyState.current, existing.candidate)
      ) {
        throw new Error('lookup_hmac_rotation_completion_inconsistent');
      }
      return existing;
    }
    await this.requireActiveLease(environmentId, input, 'grace');
    const now = this.now();
    if (existing.graceExpiresAt === null || existing.graceExpiresAt > now) {
      throw new Error('lookup_hmac_grace_not_elapsed');
    }
    const results = await this.database.batch([
      this.database
        .prepare(
          `UPDATE control_key_states
              SET state = 'complete', completed_at = ?, updated_at = ?
            WHERE environment_id = ?
              AND record_kind = 'lookup_hmac_rotation'
              AND state_key = ?
              AND state = 'grace'`
        )
        .bind(now, now, environmentId, operationId),
      this.database
        .prepare(
          `UPDATE control_key_states
              SET row_count = COALESCE(row_count, 1) + 1,
                  state = 'stable',
                  write_mode = 'current_only',
                  secondary_key_generation = NULL,
                  secondary_key_id = NULL,
                  secondary_slot = NULL,
                  secondary_key_fingerprint = NULL,
                  grace_expires_at = NULL,
                  operation_id = NULL,
                  updated_at = ?
            WHERE environment_id = ?
              AND record_kind = 'lookup_hmac_state'
              AND state_key = 'singleton'
              AND operation_id = ?
              AND state = 'grace'`
        )
        .bind(now, environmentId, operationId),
      this.database
        .prepare(
          `UPDATE control_operations
              SET status = 'succeeded', completed_at = ?, updated_at = ?
            WHERE environment_id = ? AND operation_id = ? AND status = 'running'`
        )
        .bind(now, now, environmentId, operationId),
      this.database
        .prepare(
          `DELETE FROM control_leases
            WHERE environment_id = ?
              AND lease_kind = 'directory_rewrite'
              AND lease_key = 'singleton'
              AND operation_id = ?
              AND owner_id = ?
              AND fencing_token = ?
              AND lease_expires_at > ?
              AND mutation_started = 1`
        )
        .bind(environmentId, operationId, input.ownerId, input.fencingToken, now),
    ]);
    if (results.some((item) => changes(item) !== 1)) {
      throw new Error('lookup_hmac_rotation_stale_lease');
    }
    return this.requiredRotation(environmentId, operationId);
  }

  private async snapshotAuthoritativeSources(
    environmentId: string,
    input: ControlLookupHmacRotationMutationRequest
  ): Promise<void> {
    const operationId = boundedId(input.operationId, 'invalid_lookup_hmac_operation');
    const ownerId = boundedId(input.ownerId, 'invalid_lookup_hmac_owner');
    const fencingToken = positiveInteger(input.fencingToken, 'invalid_lookup_hmac_fencing_token');
    const now = this.now();
    const operation = await this.requiredRotation(environmentId, operationId);
    if (!['activation_dual_write', 'dual_read'].includes(operation.state)) {
      throw new Error('lookup_hmac_rotation_state_conflict');
    }
    const activeTenantShards = await this.database
      .prepare(
        `SELECT shard_id, data_role, binding_ref, generation
           FROM control_tenant_shards
          WHERE environment_id = ?
            AND data_role IN ('tenant_core/users', 'tenant_pii')
            AND status = 'active'
          ORDER BY shard_id`
      )
      .bind(environmentId)
      .all<{
        shard_id: string;
        data_role: 'tenant_core/users' | 'tenant_pii';
        binding_ref: string;
        generation: number;
      }>();
    if (operation.state === 'activation_dual_write' && activeTenantShards.results.length > 0) {
      const sourceStatements = [];
      for (const shard of activeTenantShards.results) {
        const kinds: ControlLookupHmacRotationSourceKind[] =
          shard.data_role === 'tenant_core/users'
            ? ['account_id', 'external_subject']
            : ['email_exact', 'external_subject'];
        for (const sourceKind of kinds) {
          const stateKey = `${operationId}:${sourceKind}:${shard.shard_id}`;
          const payloadJson = JSON.stringify({
            routeGeneration: Number(shard.generation),
            cutoffAt: now * 1000,
            cursor: {},
            lastErrorCode: null,
          });
          sourceStatements.push(
            this.database
              .prepare(
                `INSERT INTO control_key_states (
                   environment_id, record_kind, state_key, operation_id,
                   source_kind, data_role, shard_id, binding_ref,
                   state, row_count, payload_json, updated_at
                 ) VALUES (?, 'lookup_hmac_rotation_source', ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)
                 ON CONFLICT(environment_id, record_kind, state_key) DO NOTHING`
              )
              .bind(
                environmentId,
                stateKey,
                operationId,
                sourceKind,
                shard.data_role,
                shard.shard_id,
                shard.binding_ref,
                payloadJson,
                now
              )
          );
        }
      }
      const results = await this.database.batch(sourceStatements);
      if (results.some((result) => changes(result) < 0)) {
        throw new Error('lookup_hmac_source_snapshot_failed');
      }
    }
    const persistedSources = await this.database
      .prepare(
        `SELECT state_key, operation_id, source_kind, data_role, shard_id, binding_ref,
                state, row_count, completed_at, payload_json, updated_at
           FROM control_key_states
          WHERE environment_id = ?
            AND record_kind = 'lookup_hmac_rotation_source'
            AND operation_id = ?`
      )
      .bind(environmentId, operationId)
      .all<RawRotationSourceRow>();
    const activeById = new Map(activeTenantShards.results.map((shard) => [shard.shard_id, shard]));
    for (const rawSource of persistedSources.results) {
      const parsedSource = rotationSourceView(rawSource);
      const shard = activeById.get(parsedSource.shardId);
      if (
        !shard ||
        shard.binding_ref !== parsedSource.bindingRef ||
        Number(shard.generation) !== parsedSource.routeGeneration ||
        shard.data_role !== parsedSource.dataRole
      ) {
        throw new Error('lookup_hmac_source_snapshot_drift');
      }
    }
    const lease = await this.database
      .prepare(
        `SELECT operation_id
           FROM control_leases
          WHERE environment_id = ?
            AND lease_kind = 'directory_rewrite'
            AND lease_key = 'singleton'
            AND operation_id = ?
            AND owner_id = ?
            AND fencing_token = ?
            AND lease_expires_at > ?
            AND mutation_started = 1`
      )
      .bind(environmentId, operationId, ownerId, fencingToken, now)
      .first<{ operation_id: string }>();
    if (!lease) throw new Error('lookup_hmac_rotation_stale_lease');
  }

  private async requireActiveLease(
    environmentId: string,
    input: ControlLookupHmacRotationMutationRequest,
    expectedState: ControlLookupHmacRotationView['state']
  ): Promise<void> {
    const operationId = boundedId(input.operationId, 'invalid_lookup_hmac_operation');
    const ownerId = boundedId(input.ownerId, 'invalid_lookup_hmac_owner');
    const fencingToken = positiveInteger(input.fencingToken, 'invalid_lookup_hmac_fencing_token');
    const row = await this.database
      .prepare(
        `SELECT rotation.operation_id
           FROM control_key_states rotation
           JOIN control_leases lease
             ON lease.environment_id = rotation.environment_id
            AND lease.lease_kind = 'directory_rewrite'
            AND lease.lease_key = 'singleton'
            AND lease.operation_id = rotation.operation_id
          WHERE rotation.environment_id = ?
            AND rotation.record_kind = 'lookup_hmac_rotation'
            AND rotation.state_key = ?
            AND rotation.state = ?
            AND lease.owner_id = ?
            AND lease.fencing_token = ?
            AND lease.lease_expires_at > ?
            AND lease.mutation_started = 1`
      )
      .bind(environmentId, operationId, expectedState, ownerId, fencingToken, this.now())
      .first<{ operation_id: string }>();
    if (!row) throw new Error('lookup_hmac_rotation_stale_lease');
  }

  private async rawSource(
    environmentId: string,
    stateKey: string
  ): Promise<RawRotationSourceRow | null> {
    return this.database
      .prepare(
        `SELECT state_key, operation_id, source_kind, data_role, shard_id, binding_ref,
                state, row_count, completed_at, payload_json, updated_at
           FROM control_key_states
          WHERE environment_id = ?
            AND record_kind = 'lookup_hmac_rotation_source'
            AND state_key = ?`
      )
      .bind(environmentId, stateKey)
      .first<RawRotationSourceRow>();
  }

  private async requiredSource(
    environmentId: string,
    operationId: string,
    sourceKind: ControlLookupHmacRotationSourceKind,
    shardId: string
  ): Promise<ControlLookupHmacRotationSourceShardView> {
    const row = await this.rawSource(environmentId, `${operationId}:${sourceKind}:${shardId}`);
    if (!row) throw new Error('lookup_hmac_rotation_source_not_found');
    return rotationSourceView(row);
  }

  private async rawVerificationShard(
    environmentId: string,
    stateKey: string
  ): Promise<RawRotationVerificationShardRow | null> {
    return this.database
      .prepare(
        `SELECT state_key, operation_id, shard_id, binding_ref, state, row_count,
                completed_at, payload_json, updated_at
           FROM control_key_states
          WHERE environment_id = ?
            AND record_kind = 'lookup_hmac_verification_shard'
            AND state_key = ?`
      )
      .bind(environmentId, stateKey)
      .first<RawRotationVerificationShardRow>();
  }

  private async requiredVerificationShard(
    environmentId: string,
    operationId: string,
    lookupShardId: string
  ): Promise<ControlLookupHmacRotationVerificationShardView> {
    const row = await this.rawVerificationShard(environmentId, `${operationId}:${lookupShardId}`);
    if (!row) throw new Error('lookup_hmac_verification_shard_not_found');
    return rotationVerificationShardView(row);
  }

  private async verificationAggregate(
    environmentId: string,
    operationId: string
  ): Promise<{
    currentRowCount: number;
    result: ControlLookupHmacRotationVerificationRequest['result'];
  }> {
    const rows = await this.database
      .prepare(
        `SELECT state_key, operation_id, shard_id, binding_ref, state, row_count,
                completed_at, payload_json, updated_at
           FROM control_key_states
          WHERE environment_id = ?
            AND record_kind = 'lookup_hmac_verification_shard'
            AND operation_id = ?`
      )
      .bind(environmentId, operationId)
      .all<RawRotationVerificationShardRow>();
    if (rows.results.length < 1) {
      throw new Error('lookup_hmac_verification_shards_unavailable');
    }
    let completeCount = 0;
    let currentRowCount = 0;
    let currentRowsValid = true;
    let reservationsValid = true;
    let routeReferencesValid = true;
    for (const rawShard of rows.results) {
      const shard = rotationVerificationShardView(rawShard);
      if (shard.state === 'complete') completeCount += 1;
      currentRowCount = nonNegativeInteger(
        currentRowCount + shard.currentRowCount,
        'lookup_hmac_verification_row_count_invalid'
      );
      if (!shard.currentRowsValid) currentRowsValid = false;
      if (!shard.reservationsValid) reservationsValid = false;
      if (!shard.routeReferencesValid) routeReferencesValid = false;
    }
    return {
      currentRowCount,
      result: {
        sourceShardsComplete: completeCount === rows.results.length,
        currentRowsValid,
        reservationsValid,
        routeReferencesValid,
      },
    };
  }

  private async transitionWithKeyState(
    environmentId: string,
    input: ControlLookupHmacRotationMutationRequest,
    expectedState: ControlLookupHmacRotationView['state'],
    nextState: ControlLookupHmacRotationView['state'],
    keyRotationState: ControlLookupHmacKeyStateView['rotationState'],
    writeMode: ControlLookupHmacKeyStateView['writeMode'],
    mutationStarted: boolean,
    leaseSeconds = SETUP_TRANSITION_LEASE_SECONDS
  ): Promise<ControlLookupHmacRotationView> {
    const operationId = boundedId(input.operationId, 'invalid_lookup_hmac_operation');
    const ownerId = boundedId(input.ownerId, 'invalid_lookup_hmac_owner');
    const fencingToken = positiveInteger(input.fencingToken, 'invalid_lookup_hmac_fencing_token');
    const now = this.now();
    const existing = await this.requiredRotation(environmentId, operationId);
    if (existing.state === nextState) {
      if (
        existing.ownerId !== ownerId ||
        existing.fencingToken !== fencingToken ||
        existing.leaseExpiresAt === null ||
        existing.leaseExpiresAt <= now
      ) {
        throw new Error('lookup_hmac_rotation_stale_lease');
      }
      return existing;
    }
    if (existing.state !== expectedState) {
      throw new Error('lookup_hmac_rotation_state_conflict');
    }
    const verificationPhase =
      expectedState === 'distributing'
        ? 'distribution'
        : expectedState === 'activation_dual_write'
          ? 'generation'
          : null;
    const verificationGate = verificationPhase
      ? await this.verifyCandidateEvidenceAndBuildGate(
          environmentId,
          operationId,
          verificationPhase
        )
      : null;
    if (expectedState === 'activation_dual_write') {
      const activated = await this.database
        .prepare(
          `SELECT updated_at
             FROM control_key_states
            WHERE environment_id = ?
              AND record_kind = 'lookup_hmac_state'
              AND state_key = 'singleton'
              AND operation_id = ?
              AND state = 'activation_dual_write'`
        )
        .bind(environmentId, operationId)
        .first<{ updated_at: number }>();
      if (!activated || now - Number(activated.updated_at) < LOOKUP_HMAC_DUAL_WRITE_MIN_SECONDS) {
        throw new Error('lookup_hmac_dual_write_dwell_incomplete');
      }
    }
    const atomicVerificationGate = verificationGate?.sql ?? '';
    const atomicVerificationParams = verificationGate?.params ?? [];
    const expectedMutationStarted = expectedState === 'distributing' ? 0 : 1;
    const drGate =
      expectedState === 'distributing'
        ? `AND NOT EXISTS (
             SELECT 1 FROM control_disaster_recovery_operations dr
              WHERE dr.environment_id = ?
                AND dr.state NOT IN ('completed', 'canceled', 'rolled_back')
           )`
        : '';
    const drParams = expectedState === 'distributing' ? [environmentId] : [];
    const keyStateStatement =
      expectedState === 'distributing'
        ? this.database
            .prepare(
              `UPDATE control_key_states
                  SET row_count = COALESCE(row_count, 1) + 1,
                      payload_json = '{"stateRevision":' || CAST(COALESCE(row_count, 1) + 1 AS TEXT) || '}',
                      state = ?,
                      write_mode = ?,
                      secondary_key_generation = key_generation,
                      secondary_key_id = key_id,
                      secondary_slot = slot,
                      secondary_key_fingerprint = key_fingerprint,
                      key_generation = (
                        SELECT secondary_key_generation FROM control_key_states
                         WHERE environment_id = ?
                           AND record_kind = 'lookup_hmac_rotation'
                           AND state_key = ?
                           AND state = ?
                      ),
                      key_id = (
                        SELECT secondary_key_id FROM control_key_states
                         WHERE environment_id = ?
                           AND record_kind = 'lookup_hmac_rotation'
                           AND state_key = ?
                           AND state = ?
                      ),
                      slot = (
                        SELECT secondary_slot FROM control_key_states
                         WHERE environment_id = ?
                           AND record_kind = 'lookup_hmac_rotation'
                           AND state_key = ?
                           AND state = ?
                      ),
                      key_fingerprint = (
                        SELECT secondary_key_fingerprint FROM control_key_states
                         WHERE environment_id = ?
                           AND record_kind = 'lookup_hmac_rotation'
                           AND state_key = ?
                           AND state = ?
                      ),
                      operation_id = ?,
                      updated_at = ?
                WHERE environment_id = ?
                  AND record_kind = 'lookup_hmac_state'
                  AND state_key = 'singleton'
                  AND state = 'stable'
                  AND (operation_id IS NULL OR operation_id LIKE 'op_key_init_%')
                  AND EXISTS (
                    SELECT 1 FROM control_leases lease
                     WHERE lease.environment_id = ?
                       AND lease.lease_kind = 'directory_rewrite'
                       AND lease.lease_key = 'singleton'
                       AND lease.operation_id = ?
                       AND lease.owner_id = ?
                       AND lease.fencing_token = ?
                       AND lease.lease_expires_at > ?
                       AND lease.mutation_started = 0
                  )
                  ${drGate}
                  ${atomicVerificationGate}`
            )
            .bind(
              keyRotationState,
              writeMode,
              environmentId,
              operationId,
              expectedState,
              environmentId,
              operationId,
              expectedState,
              environmentId,
              operationId,
              expectedState,
              environmentId,
              operationId,
              expectedState,
              operationId,
              now,
              environmentId,
              environmentId,
              operationId,
              ownerId,
              fencingToken,
              now,
              ...drParams,
              ...atomicVerificationParams
            )
        : this.database
            .prepare(
              `UPDATE control_key_states
                  SET row_count = COALESCE(row_count, 1) + 1,
                      payload_json = '{"stateRevision":' || CAST(COALESCE(row_count, 1) + 1 AS TEXT) || '}',
                      state = ?,
                      write_mode = ?,
                      updated_at = ?
                WHERE environment_id = ?
                  AND record_kind = 'lookup_hmac_state'
                  AND state_key = 'singleton'
                  AND operation_id = ?
                  AND state = ?
                  AND EXISTS (
                    SELECT 1 FROM control_leases lease
                     WHERE lease.environment_id = ?
                       AND lease.lease_kind = 'directory_rewrite'
                       AND lease.lease_key = 'singleton'
                       AND lease.operation_id = ?
                       AND lease.owner_id = ?
                       AND lease.fencing_token = ?
                       AND lease.lease_expires_at > ?
                       AND lease.mutation_started = 1
                  )
                  ${atomicVerificationGate}`
            )
            .bind(
              keyRotationState,
              writeMode,
              now,
              environmentId,
              operationId,
              expectedState,
              environmentId,
              operationId,
              ownerId,
              fencingToken,
              now,
              ...atomicVerificationParams
            );
    const results = await this.database.batch([
      keyStateStatement,
      this.database
        .prepare(
          `UPDATE control_key_states
              SET state = ?, updated_at = ?
            WHERE environment_id = ?
              AND record_kind = 'lookup_hmac_rotation'
              AND state_key = ?
              AND state = ?
              AND EXISTS (
                SELECT 1 FROM control_leases lease
                 WHERE lease.environment_id = ?
                   AND lease.lease_kind = 'directory_rewrite'
                   AND lease.lease_key = 'singleton'
                   AND lease.operation_id = ?
                   AND lease.owner_id = ?
                   AND lease.fencing_token = ?
                   AND lease.lease_expires_at > ?
                   AND lease.mutation_started = ?
              )
              ${drGate}
              ${atomicVerificationGate}`
        )
        .bind(
          nextState,
          now,
          environmentId,
          operationId,
          expectedState,
          environmentId,
          operationId,
          ownerId,
          fencingToken,
          now,
          expectedMutationStarted,
          ...drParams,
          ...atomicVerificationParams
        ),
      this.database
        .prepare(
          `UPDATE control_leases
              SET mutation_started = ?, lease_expires_at = ?, updated_at = ?
            WHERE environment_id = ?
              AND lease_kind = 'directory_rewrite'
              AND lease_key = 'singleton'
              AND operation_id = ?
              AND owner_id = ?
              AND fencing_token = ?
              AND lease_expires_at > ?
              AND mutation_started = ?
              ${drGate}
              ${atomicVerificationGate}`
        )
        .bind(
          mutationStarted ? 1 : 0,
          now + leaseSeconds,
          now,
          environmentId,
          operationId,
          ownerId,
          fencingToken,
          now,
          expectedMutationStarted,
          ...drParams,
          ...atomicVerificationParams
        ),
    ]);
    if (results.some((item) => changes(item) !== 1)) {
      if (expectedState === 'distributing') {
        await this.assertNoActiveDisasterRecovery(environmentId);
      }
      throw new Error('lookup_hmac_rotation_stale_lease');
    }
    return this.requiredRotation(environmentId, operationId);
  }

  private async resumeSetupTransition(
    environmentId: string,
    existing: ControlLookupHmacRotationView,
    ownerId: string
  ): Promise<ControlLookupHmacRotationView> {
    if (existing.state !== 'distributing' && existing.state !== 'activation_dual_write') {
      return existing;
    }
    const now = this.now();
    if (existing.leaseExpiresAt !== null && existing.leaseExpiresAt > now) {
      if (existing.ownerId !== ownerId) throw new Error('directory_rewrite_lease_active');
      return existing;
    }
    const fencingToken = nextDirectoryRewriteFencingToken({
      current: {
        operationId: existing.operationId,
        fencingToken: existing.fencingToken,
        leaseExpiresAt: existing.leaseExpiresAt ?? 0,
        mutationStarted: existing.mutationStarted,
      },
      nextOperationId: existing.operationId,
      now,
    });
    const updated = await this.database
      .prepare(
        `UPDATE control_leases
            SET owner_id = ?, fencing_token = ?, lease_expires_at = ?, updated_at = ?
          WHERE environment_id = ?
            AND lease_kind = 'directory_rewrite'
            AND lease_key = 'singleton'
            AND operation_id = ?
            AND fencing_token = ?
            AND lease_expires_at <= ?
            AND mutation_started = ?
            AND EXISTS (
              SELECT 1 FROM control_key_states rotation
               WHERE rotation.environment_id = ?
                 AND rotation.record_kind = 'lookup_hmac_rotation'
                 AND rotation.state_key = ?
                 AND rotation.state IN ('distributing', 'activation_dual_write')
            )`
      )
      .bind(
        ownerId,
        fencingToken,
        now +
          SETUP_TRANSITION_LEASE_SECONDS +
          // A resumed dual-write still has the dwell ahead of it (see activate).
          (existing.state === 'activation_dual_write' ? LOOKUP_HMAC_DUAL_WRITE_MIN_SECONDS : 0),
        now,
        environmentId,
        existing.operationId,
        existing.fencingToken,
        now,
        existing.mutationStarted ? 1 : 0,
        environmentId,
        existing.operationId
      )
      .run();
    if (changes(updated) !== 1) {
      const refreshed = await this.requiredRotation(environmentId, existing.operationId);
      if (
        refreshed.ownerId === ownerId &&
        refreshed.leaseExpiresAt !== null &&
        refreshed.leaseExpiresAt > now
      ) {
        return refreshed;
      }
      throw new Error('directory_rewrite_lease_active');
    }
    return this.requiredRotation(environmentId, existing.operationId);
  }

  private async rawRotationByOperation(
    environmentId: string,
    operationId: string
  ): Promise<RawRotationRow | null> {
    return this.database
      .prepare(
        `SELECT rotation.operation_id, rotation.state,
                rotation.key_generation AS source_key_generation,
                rotation.key_id AS source_key_id,
                rotation.slot AS source_key_slot,
                rotation.key_fingerprint AS source_key_fingerprint,
                rotation.secondary_key_generation AS candidate_key_generation,
                rotation.secondary_key_id AS candidate_key_id,
                rotation.secondary_slot AS candidate_key_slot,
                rotation.secondary_key_fingerprint AS candidate_key_fingerprint,
                rotation.row_count AS source_row_count,
                rotation.secondary_row_count AS current_row_count,
                rotation.grace_expires_at,
                rotation.payload_json,
                rotation.updated_at,
                lease.owner_id, lease.fencing_token, lease.lease_expires_at,
                lease.mutation_started
           FROM control_key_states rotation
           LEFT JOIN control_leases lease
             ON lease.environment_id = rotation.environment_id
            AND lease.lease_kind = 'directory_rewrite'
            AND lease.lease_key = 'singleton'
            AND lease.operation_id = rotation.operation_id
          WHERE rotation.environment_id = ?
            AND rotation.record_kind = 'lookup_hmac_rotation'
            AND rotation.state_key = ?`
      )
      .bind(environmentId, operationId)
      .first<RawRotationRow>();
  }

  private async rotationByOperation(
    environmentId: string,
    operationId: string
  ): Promise<ControlLookupHmacRotationView | null> {
    const row = await this.rawRotationByOperation(environmentId, operationId);
    return row ? rotationView(row) : null;
  }

  private async requiredRotation(
    environmentId: string,
    operationId: string
  ): Promise<ControlLookupHmacRotationView> {
    const result = await this.rotationByOperation(environmentId, operationId);
    if (!result) throw new Error('lookup_hmac_rotation_not_found');
    return result;
  }
}

function changes(result: D1Result<unknown>): number {
  const value = result.meta.changes ?? 0;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('lookup_hmac_result_invalid');
  return value;
}

function boundedId(value: unknown, code: string): string {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) throw new Error(code);
  return value;
}

function positiveInteger(value: unknown, code: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error(code);
  return value as number;
}

function nonNegativeInteger(value: unknown, code: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(code);
  return value as number;
}

function checkpointJson(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('invalid_lookup_hmac_checkpoint');
  }
  const encoded = JSON.stringify(value);
  if (new TextEncoder().encode(encoded).byteLength > MAX_CHECKPOINT_BYTES) {
    throw new Error('invalid_lookup_hmac_checkpoint');
  }
  return encoded;
}

function sourceKindValue(value: unknown): ControlLookupHmacRotationSourceKind {
  if (value !== 'account_id' && value !== 'email_exact' && value !== 'external_subject') {
    throw new Error('invalid_lookup_hmac_source_kind');
  }
  return value;
}

function verificationResult(
  value: unknown
): ControlLookupHmacRotationVerificationRequest['result'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('invalid_lookup_hmac_verification_result');
  }
  const row = value as Record<string, unknown>;
  const keys = [
    'sourceShardsComplete',
    'currentRowsValid',
    'reservationsValid',
    'routeReferencesValid',
  ] as const;
  if (
    Object.keys(row).length !== keys.length ||
    Object.keys(row).some((key) => !keys.includes(key as (typeof keys)[number])) ||
    keys.some((key) => typeof row[key] !== 'boolean')
  ) {
    throw new Error('invalid_lookup_hmac_verification_result');
  }
  return {
    sourceShardsComplete: row.sourceShardsComplete as boolean,
    currentRowsValid: row.currentRowsValid as boolean,
    reservationsValid: row.reservationsValid as boolean,
    routeReferencesValid: row.routeReferencesValid as boolean,
  };
}

function verificationShardResult(
  value: unknown
): ControlLookupHmacRotationVerificationShardCheckpointRequest['result'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('invalid_lookup_hmac_verification_result');
  }
  const row = value as Record<string, unknown>;
  const keys = ['currentRowsValid', 'reservationsValid', 'routeReferencesValid'] as const;
  if (
    Object.keys(row).length !== keys.length ||
    Object.keys(row).some((key) => !keys.includes(key as (typeof keys)[number])) ||
    keys.some((key) => typeof row[key] !== 'boolean')
  ) {
    throw new Error('invalid_lookup_hmac_verification_result');
  }
  return {
    currentRowsValid: row.currentRowsValid as boolean,
    reservationsValid: row.reservationsValid as boolean,
    routeReferencesValid: row.routeReferencesValid as boolean,
  };
}

function rotationSourceView(row: RawRotationSourceRow): ControlLookupHmacRotationSourceShardView {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload_json) as unknown;
  } catch {
    throw new Error('lookup_hmac_source_cursor_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('lookup_hmac_source_cursor_invalid');
  }
  const payload = parsed as {
    routeGeneration?: unknown;
    cutoffAt?: unknown;
    cursor?: unknown;
  };
  const cursor = payload.cursor ?? {};
  if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) {
    throw new Error('lookup_hmac_source_cursor_invalid');
  }
  return {
    operationId: boundedId(row.operation_id, 'lookup_hmac_source_operation_invalid'),
    sourceKind: sourceKindValue(row.source_kind),
    dataRole: row.data_role,
    shardId: boundedId(row.shard_id, 'lookup_hmac_source_shard_invalid'),
    bindingRef: bindingRefValue(row.binding_ref),
    routeGeneration: positiveInteger(
      payload.routeGeneration,
      'lookup_hmac_source_route_generation_invalid'
    ),
    cutoffAt: positiveInteger(payload.cutoffAt, 'lookup_hmac_source_cutoff_invalid'),
    state: row.state,
    cursor: cursor as Record<string, unknown>,
    sourceRowCount: nonNegativeInteger(row.row_count ?? 0, 'lookup_hmac_source_row_count_invalid'),
    completedAt: row.completed_at,
    updatedAt: nonNegativeInteger(row.updated_at, 'lookup_hmac_source_updated_at_invalid'),
  };
}

function rotationVerificationShardView(
  row: RawRotationVerificationShardRow
): ControlLookupHmacRotationVerificationShardView {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload_json) as unknown;
  } catch {
    throw new Error('lookup_hmac_verification_cursor_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('lookup_hmac_verification_cursor_invalid');
  }
  const payload = parsed as {
    cursor?: unknown;
    currentRowsValid?: unknown;
    reservationsValid?: unknown;
    routeReferencesValid?: unknown;
  };
  const cursor = payload.cursor ?? {};
  if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) {
    throw new Error('lookup_hmac_verification_cursor_invalid');
  }
  if (
    typeof payload.currentRowsValid !== 'boolean' ||
    typeof payload.reservationsValid !== 'boolean' ||
    typeof payload.routeReferencesValid !== 'boolean'
  ) {
    throw new Error('lookup_hmac_verification_result_invalid');
  }
  return {
    operationId: boundedId(row.operation_id, 'lookup_hmac_verification_operation_invalid'),
    lookupShardId: boundedId(row.shard_id, 'lookup_hmac_verification_shard_invalid'),
    bindingRef: bindingRefValue(row.binding_ref),
    state: row.state,
    cursor: cursor as Record<string, unknown>,
    currentRowCount: nonNegativeInteger(
      row.row_count ?? 0,
      'lookup_hmac_verification_row_count_invalid'
    ),
    currentRowsValid: payload.currentRowsValid,
    reservationsValid: payload.reservationsValid,
    routeReferencesValid: payload.routeReferencesValid,
    completedAt: row.completed_at,
    updatedAt: nonNegativeInteger(row.updated_at, 'lookup_hmac_verification_updated_at_invalid'),
  };
}

function bindingRefValue(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Z][A-Z0-9_]{0,127}$/u.test(value)) {
    throw new Error('lookup_hmac_source_binding_invalid');
  }
  return value;
}

function sameMetadata(
  left: ControlLookupHmacKeyMetadata,
  right: ControlLookupHmacKeyMetadata
): boolean {
  return (
    left.generation === right.generation &&
    left.keyId === right.keyId &&
    left.slot === right.slot &&
    left.fingerprint === right.fingerprint
  );
}

function rotationView(row: RawRotationRow): ControlLookupHmacRotationView {
  const payload = parseRotationPayload(row.payload_json);
  return {
    operationId: row.operation_id,
    state: row.state,
    source: validateLookupHmacKeyMetadata({
      generation: row.source_key_generation,
      keyId: row.source_key_id,
      slot: row.source_key_slot,
      fingerprint: row.source_key_fingerprint,
    }),
    candidate: validateLookupHmacKeyMetadata({
      generation: row.candidate_key_generation,
      keyId: row.candidate_key_id,
      slot: row.candidate_key_slot,
      fingerprint: row.candidate_key_fingerprint,
    }),
    checkpoint: payload.authoritativeCheckpoint,
    sourceRowCount: row.source_row_count,
    currentRowCount: row.current_row_count,
    verificationAttemptCount: payload.verificationAttemptCount,
    graceExpiresAt: row.grace_expires_at,
    ownerId: row.owner_id,
    fencingToken: row.fencing_token ?? 0,
    leaseExpiresAt: row.lease_expires_at,
    mutationStarted: row.mutation_started === 1,
    updatedAt: row.updated_at,
  };
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
