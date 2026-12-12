import type { D1Database, D1DatabaseSession, D1Result } from '@cloudflare/workers-types';
import type {
  PluginRunnerRegistryClaims,
  PluginRunnerRegistryShard,
} from '@authrim/ar-lib-core/control-plane';
import { parseJsonObject } from './schema-json';

const SWEEP_BATCH_SIZE = 200;
const SWEEP_INTERVAL_SECONDS = 5 * 60;
const SWEEP_TARGET_SECONDS = 5 * 60;
const SHARD_LEASE_SECONDS = 45;
const ID_CHUNK = 90;
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u;

function idChunks<T>(ids: readonly T[]): T[][] {
  const chunks: T[][] = [];
  for (let offset = 0; offset < ids.length; offset += ID_CHUNK) {
    chunks.push(ids.slice(offset, offset + ID_CHUNK));
  }
  return chunks;
}

interface StoredRegistryStateValue {
  active_generation: number;
  pending_generation: number | null;
  pending_cursor: number;
  pending_shard_count: number;
  sweep_started_at: number | null;
  sweep_completed_at: number | null;
  sweep_overdue: 0 | 1;
}

interface StoredRegistryShardValue {
  binding_ref: string;
  data_role: string;
  residency_partition: string;
  route_generation: number;
  registry_generation: number;
}

interface RegistryStateCoordinationRow {
  epoch_or_version: number | string;
  value_json: string | null;
}

interface DueShardCoordinationRow {
  tenant_shard_id: string;
  correlation_id: string | null;
  shard_value_json: string | null;
  fencing_token: number | string;
}

interface FinishedShardRow {
  next_due_at: number | string | null;
  last_completed_at: number | string | null;
  last_error_code: string | null;
  lease_owner: string | null;
  epoch_or_version: number | string;
}

interface ClaimedCursorRow {
  state_key: string;
  epoch_or_version: number | string;
}

export interface ClaimedRunnerShard {
  shardId: string;
  bindingRef: string;
  dataRole: 'tenant_core/default' | 'tenant_core/users';
  residencyPartition: string;
  routeGeneration: number;
  ownerId: string;
  fencingToken: number;
}

export interface RegistrySweepProgress {
  generation: number;
  startIndex: number;
  nextIndex: number;
  complete: boolean;
  overdue: boolean;
  shards: PluginRunnerRegistryShard[];
}

function primary(db: D1Database): D1DatabaseSession {
  if (typeof db.withSession !== 'function') {
    throw new Error('plugin_runner_state_d1_session_required');
  }
  return db.withSession('first-primary');
}

function integer(value: number | string | null, code: string, minimum = 0): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) throw new Error(code);
  return parsed;
}

function rowState(row: RegistryStateCoordinationRow | null): {
  activeGeneration: number;
  pendingGeneration: number | null;
  pendingCursor: number;
  pendingShardCount: number;
  sweepStartedAt: number | null;
  sweepCompletedAt: number | null;
  rawJson: string;
} {
  if (!row || row.value_json === null) throw new Error('plugin_runner_registry_state_missing');
  const parsed = parseJsonObject<Record<string, unknown>>(
    row.value_json,
    'plugin_runner_registry_state_missing'
  );
  const activeGeneration = integer(
    (parsed.active_generation as number | string | null) ?? null,
    'plugin_runner_registry_active_generation_invalid'
  );
  const pendingGeneration =
    parsed.pending_generation === null || parsed.pending_generation === undefined
      ? null
      : integer(
          parsed.pending_generation as number | string,
          'plugin_runner_registry_pending_generation_invalid',
          1
        );
  const pendingCursor = integer(
    (parsed.pending_cursor as number | string | null) ?? null,
    'plugin_runner_registry_cursor_invalid'
  );
  const pendingShardCount = integer(
    (parsed.pending_shard_count as number | string | null) ?? null,
    'plugin_runner_registry_shard_count_invalid'
  );
  const sweepStartedAt =
    parsed.sweep_started_at === null || parsed.sweep_started_at === undefined
      ? null
      : integer(
          parsed.sweep_started_at as number | string,
          'plugin_runner_registry_started_at_invalid',
          1
        );
  const sweepCompletedAt =
    parsed.sweep_completed_at === null || parsed.sweep_completed_at === undefined
      ? null
      : integer(
          parsed.sweep_completed_at as number | string,
          'plugin_runner_registry_completed_at_invalid',
          1
        );
  return {
    activeGeneration,
    pendingGeneration,
    pendingCursor,
    pendingShardCount,
    sweepStartedAt,
    sweepCompletedAt,
    rawJson: row.value_json,
  };
}

function encodeRegistryState(value: StoredRegistryStateValue): string {
  return JSON.stringify(value);
}

function assertBatch(results: D1Result<unknown>[], expected: number, code: string): void {
  if (
    results.length !== expected ||
    results.some((result) => result.success !== true || result.error !== undefined)
  ) {
    throw new Error(code);
  }
}

export class D1PluginRunnerStateRepository {
  constructor(private readonly db: D1Database) {}

  async advanceSweep(
    registry: PluginRunnerRegistryClaims,
    now: number
  ): Promise<RegistrySweepProgress | null> {
    if (!Number.isSafeInteger(now) || now < 1) {
      throw new Error('plugin_runner_registry_now_invalid');
    }
    const session = primary(this.db);
    let state = rowState(
      await session
        .prepare(
          `SELECT epoch_or_version, value_json
             FROM plugin_coordination_state
            WHERE scope_id = '__runner__' AND namespace = 'registry_state' AND state_key = 'active'`
        )
        .first<RegistryStateCoordinationRow>()
    );
    if (
      registry.generation < state.activeGeneration ||
      (state.pendingGeneration !== null && registry.generation < state.pendingGeneration)
    ) {
      throw new Error('plugin_runner_registry_generation_rollback');
    }

    if (state.pendingGeneration !== null && registry.generation > state.pendingGeneration) {
      const nextJson = encodeRegistryState({
        active_generation: state.activeGeneration,
        pending_generation: registry.generation,
        pending_cursor: 0,
        pending_shard_count: registry.shards.length,
        sweep_started_at: now,
        sweep_completed_at: null,
        sweep_overdue: 0,
      });
      const statements = [
        session
          .prepare(
            `UPDATE plugin_coordination_state
                SET epoch_or_version = 0
              WHERE scope_id = '__runner__' AND namespace = 'registry_shard'
                AND epoch_or_version = 1`
          )
          .bind(),
        session
          .prepare(
            `UPDATE plugin_coordination_state
                SET value_json = ?, last_error_code = NULL, updated_at = ?
              WHERE scope_id = '__runner__' AND namespace = 'registry_state'
                AND state_key = 'active' AND value_json = ?`
          )
          .bind(nextJson, now, state.rawJson),
      ];
      const results = await session.batch(statements);
      assertBatch(results, statements.length, 'plugin_runner_registry_sweep_supersede_failed');
      if ((results.at(-1)?.meta.changes ?? 0) !== 1) {
        throw new Error('plugin_runner_registry_sweep_supersede_stale');
      }
      state = {
        ...state,
        pendingGeneration: registry.generation,
        pendingCursor: 0,
        pendingShardCount: registry.shards.length,
        sweepStartedAt: now,
        sweepCompletedAt: null,
        rawJson: nextJson,
      };
    }

    const periodicSweepDue =
      state.pendingGeneration === null &&
      registry.generation === state.activeGeneration &&
      (state.sweepCompletedAt === null || state.sweepCompletedAt + SWEEP_INTERVAL_SECONDS <= now);
    const newGeneration = registry.generation > state.activeGeneration;
    if (state.pendingGeneration === null && (newGeneration || periodicSweepDue)) {
      const nextJson = encodeRegistryState({
        active_generation: state.activeGeneration,
        pending_generation: registry.generation,
        pending_cursor: 0,
        pending_shard_count: registry.shards.length,
        sweep_started_at: now,
        sweep_completed_at: null,
        sweep_overdue: 0,
      });
      const statements = [];
      if (newGeneration) {
        statements.push(
          session
            .prepare(
              `UPDATE plugin_coordination_state
                  SET epoch_or_version = 0
                WHERE scope_id = '__runner__' AND namespace = 'registry_shard'
                  AND epoch_or_version = 1`
            )
            .bind()
        );
      }
      statements.push(
        session
          .prepare(
            `UPDATE plugin_coordination_state
                SET value_json = ?, last_error_code = NULL, updated_at = ?
              WHERE scope_id = '__runner__' AND namespace = 'registry_state'
                AND state_key = 'active' AND value_json = ?`
          )
          .bind(nextJson, now, state.rawJson)
      );
      const results = await session.batch(statements);
      assertBatch(results, statements.length, 'plugin_runner_registry_sweep_start_failed');
      if ((results.at(-1)?.meta.changes ?? 0) !== 1) {
        throw new Error('plugin_runner_registry_sweep_start_stale');
      }
      state = {
        ...state,
        pendingGeneration: registry.generation,
        pendingCursor: 0,
        pendingShardCount: registry.shards.length,
        sweepStartedAt: now,
        sweepCompletedAt: null,
        rawJson: nextJson,
      };
    }

    if (state.pendingGeneration === null) return null;
    if (
      state.pendingGeneration !== registry.generation ||
      state.pendingShardCount !== registry.shards.length ||
      state.pendingCursor > registry.shards.length
    ) {
      throw new Error('plugin_runner_registry_sweep_state_mismatch');
    }
    const startIndex = state.pendingCursor;
    const shards = registry.shards.slice(startIndex, startIndex + SWEEP_BATCH_SIZE);
    const nextIndex = startIndex + shards.length;
    const complete = nextIndex === registry.shards.length;
    const overdue = (state.sweepStartedAt ?? now) + SWEEP_TARGET_SECONDS < now;
    const statements = shards.map((shard) => {
      const shardJson = JSON.stringify({
        binding_ref: shard.bindingRef,
        data_role: shard.dataRole,
        residency_partition: shard.residencyPartition,
        route_generation: shard.routeGeneration,
        registry_generation: registry.generation,
      } satisfies StoredRegistryShardValue);
      return session
        .prepare(
          `INSERT INTO plugin_coordination_state (
             scope_id, namespace, state_key, epoch_or_version, correlation_id,
             value_json, updated_at
           ) VALUES ('__runner__', 'registry_shard', ?, 1, ?, ?, ?)
           ON CONFLICT(scope_id, namespace, state_key) DO UPDATE SET
             epoch_or_version = 1,
             correlation_id = excluded.correlation_id,
             value_json = excluded.value_json,
             updated_at = excluded.updated_at`
        )
        .bind(shard.shardId, shard.bindingRef, shardJson, now);
    });
    for (const chunk of idChunks(shards)) {
      statements.push(
        ...chunk.map((shard) =>
          session
            .prepare(
              `INSERT INTO plugin_coordination_state (
                 scope_id, namespace, state_key, epoch_or_version, correlation_id,
                 value_json, next_due_at, budget_remaining, updated_at
               ) VALUES ('__runner__', 'shard_cursor', ?, 0, ?, '{}', NULL, 0, ?)
               ON CONFLICT(scope_id, namespace, state_key) DO NOTHING`
            )
            .bind(shard.shardId, String(shard.routeGeneration), now)
        )
      );
    }
    const nextStateJson = complete
      ? encodeRegistryState({
          active_generation: registry.generation,
          pending_generation: null,
          pending_cursor: 0,
          pending_shard_count: 0,
          sweep_started_at: state.sweepStartedAt,
          sweep_completed_at: now,
          sweep_overdue: overdue ? 1 : 0,
        })
      : encodeRegistryState({
          active_generation: state.activeGeneration,
          pending_generation: registry.generation,
          pending_cursor: nextIndex,
          pending_shard_count: registry.shards.length,
          sweep_started_at: state.sweepStartedAt,
          sweep_completed_at: state.sweepCompletedAt,
          sweep_overdue: overdue ? 1 : 0,
        });
    statements.push(
      complete
        ? session
            .prepare(
              `UPDATE plugin_coordination_state
                  SET epoch_or_version = ?,
                      value_json = ?,
                      last_completed_at = ?,
                      last_error_code = CASE WHEN ? = 1
                        THEN 'plugin_runner_full_sweep_overdue' ELSE NULL END,
                      updated_at = ?
                WHERE scope_id = '__runner__' AND namespace = 'registry_state'
                  AND state_key = 'active' AND value_json = ?`
            )
            .bind(registry.generation, nextStateJson, now, overdue ? 1 : 0, now, state.rawJson)
        : session
            .prepare(
              `UPDATE plugin_coordination_state
                  SET value_json = ?, updated_at = ?
                WHERE scope_id = '__runner__' AND namespace = 'registry_state'
                  AND state_key = 'active' AND value_json = ?`
            )
            .bind(nextStateJson, now, state.rawJson)
    );
    const results = await session.batch(statements);
    assertBatch(results, statements.length, 'plugin_runner_registry_sweep_advance_failed');
    if ((results.at(-1)?.meta.changes ?? 0) !== 1) {
      throw new Error('plugin_runner_registry_sweep_advance_stale');
    }
    return { generation: registry.generation, startIndex, nextIndex, complete, overdue, shards };
  }

  async claimDueShards(input: {
    ownerId: string;
    now: number;
    limit: number;
    shardIds?: readonly string[];
  }): Promise<ClaimedRunnerShard[]> {
    if (
      !SAFE_ID.test(input.ownerId) ||
      !Number.isSafeInteger(input.now) ||
      input.now < 1 ||
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > SWEEP_BATCH_SIZE ||
      input.shardIds?.some((id) => !SAFE_ID.test(id))
    ) {
      throw new Error('plugin_runner_shard_claim_input_invalid');
    }
    const session = primary(this.db);
    let rawCandidates: DueShardCoordinationRow[];
    if (input.shardIds && input.shardIds.length > 0) {
      if (input.shardIds.length > SWEEP_BATCH_SIZE) {
        throw new Error('plugin_runner_shard_claim_input_invalid');
      }
      rawCandidates = [];
      for (const chunk of idChunks(input.shardIds)) {
        const placeholders = chunk.map(() => '?').join(', ');
        const result = await session
          .prepare(
            `SELECT registry.state_key AS tenant_shard_id,
                    registry.correlation_id,
                    registry.value_json AS shard_value_json,
                    cursor.epoch_or_version AS fencing_token
               FROM plugin_coordination_state registry
               JOIN plugin_coordination_state cursor
                 ON cursor.scope_id = '__runner__'
                AND cursor.namespace = 'shard_cursor'
                AND cursor.state_key = registry.state_key
              WHERE registry.scope_id = '__runner__'
                AND registry.namespace = 'registry_shard'
                AND registry.epoch_or_version = 1
                AND registry.state_key IN (${placeholders})
                AND (cursor.lease_expires_at IS NULL OR cursor.lease_expires_at <= ?)
              ORDER BY registry.state_key LIMIT ?`
          )
          .bind(...chunk, input.now, input.limit)
          .all<DueShardCoordinationRow>();
        rawCandidates.push(...result.results);
      }
      rawCandidates.sort((left, right) =>
        left.tenant_shard_id < right.tenant_shard_id
          ? -1
          : left.tenant_shard_id > right.tenant_shard_id
            ? 1
            : 0
      );
      rawCandidates = rawCandidates.slice(0, input.limit);
    } else {
      const result = await session
        .prepare(
          `SELECT registry.state_key AS tenant_shard_id,
                  registry.correlation_id,
                  registry.value_json AS shard_value_json,
                  cursor.epoch_or_version AS fencing_token
             FROM plugin_coordination_state registry
             JOIN plugin_coordination_state cursor
               ON cursor.scope_id = '__runner__'
              AND cursor.namespace = 'shard_cursor'
              AND cursor.state_key = registry.state_key
            WHERE registry.scope_id = '__runner__'
              AND registry.namespace = 'registry_shard'
              AND registry.epoch_or_version = 1
              AND (cursor.next_due_at IS NULL OR cursor.next_due_at <= ?)
              AND (cursor.lease_expires_at IS NULL OR cursor.lease_expires_at <= ?)
            ORDER BY COALESCE(cursor.next_due_at, 0), registry.state_key LIMIT ?`
        )
        .bind(input.now, input.now, input.limit)
        .all<DueShardCoordinationRow>();
      rawCandidates = result.results;
    }

    const candidates = rawCandidates.map((row) => {
      const parsed = parseJsonObject<Record<string, unknown>>(
        row.shard_value_json,
        'plugin_runner_shard_candidate_invalid'
      );
      const bindingRef =
        typeof parsed.binding_ref === 'string' ? parsed.binding_ref : (row.correlation_id ?? '');
      const dataRole = typeof parsed.data_role === 'string' ? parsed.data_role : '';
      const residencyPartition =
        typeof parsed.residency_partition === 'string' ? parsed.residency_partition : '';
      if (
        !SAFE_ID.test(row.tenant_shard_id) ||
        !/^[A-Z][A-Z0-9_]*_TDB_[A-Z0-9_]{1,120}$/u.test(bindingRef) ||
        (dataRole !== 'tenant_core/default' && dataRole !== 'tenant_core/users')
      ) {
        throw new Error('plugin_runner_shard_candidate_invalid');
      }
      integer(row.fencing_token, 'plugin_runner_shard_fencing_token_invalid');
      const routeGeneration = integer(
        (parsed.route_generation as number | string | null) ?? null,
        'plugin_runner_shard_route_generation_invalid',
        1
      );
      return {
        tenant_shard_id: row.tenant_shard_id,
        binding_ref: bindingRef,
        data_role: dataRole,
        residency_partition: residencyPartition,
        route_generation: routeGeneration,
      };
    });

    if (candidates.length === 0) return [];
    const candidateIds = candidates.map((row) => row.tenant_shard_id);
    const leaseExpiresAt = input.now + SHARD_LEASE_SECONDS;
    const updates = await session.batch(
      idChunks(candidateIds).map((chunk) =>
        session
          .prepare(
            `UPDATE plugin_coordination_state
                SET lease_owner = ?, lease_expires_at = ?,
                    epoch_or_version = epoch_or_version + 1,
                    updated_at = ?
              WHERE scope_id = '__runner__' AND namespace = 'shard_cursor'
                AND state_key IN (${chunk.map(() => '?').join(', ')})
                AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`
          )
          .bind(input.ownerId, leaseExpiresAt, input.now, ...chunk, input.now)
      )
    );
    if (updates.every((update) => (update.meta.changes ?? 0) === 0)) return [];
    const reflectedRows: ClaimedCursorRow[] = [];
    for (const chunk of idChunks(candidateIds)) {
      const reflected = await session
        .prepare(
          `SELECT state_key, epoch_or_version
             FROM plugin_coordination_state
            WHERE scope_id = '__runner__' AND namespace = 'shard_cursor'
              AND lease_owner = ? AND lease_expires_at = ?
              AND state_key IN (${chunk.map(() => '?').join(', ')})`
        )
        .bind(input.ownerId, leaseExpiresAt, ...chunk)
        .all<ClaimedCursorRow>();
      reflectedRows.push(...reflected.results);
    }
    const claimedFencing = new Map(
      reflectedRows.map((row) => [
        row.state_key,
        integer(row.epoch_or_version, 'plugin_runner_shard_fencing_token_invalid', 1),
      ])
    );
    return candidates.flatMap((row) => {
      const fencingToken = claimedFencing.get(row.tenant_shard_id);
      if (
        fencingToken === undefined ||
        (row.data_role !== 'tenant_core/default' && row.data_role !== 'tenant_core/users')
      ) {
        return [];
      }
      return [
        {
          shardId: row.tenant_shard_id,
          bindingRef: row.binding_ref,
          dataRole: row.data_role,
          residencyPartition: row.residency_partition,
          routeGeneration: row.route_generation,
          ownerId: input.ownerId,
          fencingToken,
        } satisfies ClaimedRunnerShard,
      ];
    });
  }

  async finishShard(input: {
    claim: ClaimedRunnerShard;
    now: number;
    nextDueAt: number | null;
    errorCode?: string;
  }): Promise<void> {
    if (
      !Number.isSafeInteger(input.now) ||
      input.now < 1 ||
      (input.nextDueAt !== null &&
        (!Number.isSafeInteger(input.nextDueAt) || input.nextDueAt < input.now)) ||
      (input.errorCode !== undefined && !/^[a-z][a-z0-9_:-]{0,127}$/u.test(input.errorCode))
    ) {
      throw new Error('plugin_runner_shard_finish_input_invalid');
    }
    const result = await primary(this.db)
      .prepare(
        `UPDATE plugin_coordination_state
            SET next_due_at = ?,
                last_completed_at = ?,
                correlation_id = ?,
                last_error_code = ?,
                budget_remaining = CASE WHEN ? IS NULL THEN 0 ELSE budget_remaining + 1 END,
                lease_owner = NULL,
                lease_expires_at = NULL,
                updated_at = ?
          WHERE scope_id = '__runner__' AND namespace = 'shard_cursor'
            AND state_key = ? AND lease_owner = ? AND epoch_or_version = ?`
      )
      .bind(
        input.nextDueAt,
        input.now,
        String(input.claim.routeGeneration),
        input.errorCode ?? null,
        input.errorCode ?? null,
        input.now,
        input.claim.shardId,
        input.claim.ownerId,
        input.claim.fencingToken
      )
      .run();
    if ((result.meta.changes ?? 0) === 1) return;
    const reflected = await primary(this.db)
      .prepare(
        `SELECT next_due_at, last_completed_at, last_error_code, lease_owner, epoch_or_version
           FROM plugin_coordination_state
          WHERE scope_id = '__runner__' AND namespace = 'shard_cursor' AND state_key = ?`
      )
      .bind(input.claim.shardId)
      .first<FinishedShardRow>();
    if (
      reflected &&
      reflected.lease_owner === null &&
      integer(reflected.epoch_or_version, 'plugin_runner_shard_fencing_token_invalid') ===
        input.claim.fencingToken &&
      integer(reflected.last_completed_at, 'plugin_runner_shard_last_scan_invalid', 1) ===
        input.now &&
      (reflected.next_due_at === null
        ? input.nextDueAt === null
        : integer(reflected.next_due_at, 'plugin_runner_next_due_invalid') === input.nextDueAt) &&
      reflected.last_error_code === (input.errorCode ?? null)
    ) {
      return;
    }
    throw new Error('plugin_runner_shard_finish_stale');
  }
}
