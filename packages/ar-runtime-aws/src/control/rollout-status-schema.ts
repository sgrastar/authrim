/**
 * C1 test/contract schema: the PostgreSQL shape of the four Control tables read by
 * `readReleaseMigrationRolloutStatus`, translated from their latest D1 definitions in
 * migrations/control/d1/001_0_5_0_control_baseline.sql (0.5.1 does not change them).
 *
 * This is NOT a migration. It exists so the PostgreSQL test can prove the shared read against the
 * same columns, keys and CHECK constraints as D1. Delivering the Control schema to PostgreSQL through
 * a `control-postgresql` migration stream is a later change.
 *
 * Translation rules:
 * - Every INTEGER column is BIGINT (SQLite INTEGER is 64-bit; epoch columns need it).
 * - `GLOB '*[^0-9a-f]*'` digest checks become a regular expression; `json_valid`/`json_type`
 *   become a `jsonb` cast (invalid JSON then fails the insert with a cast error instead of a CHECK
 *   violation, which still rejects the row).
 * - Identifier columns that the read orders by use `COLLATE "C"`, the byte order that SQLite's
 *   default BINARY collation uses, so ties sort the same on both databases.
 * - Foreign keys to tables outside these four (environments, release pins, desired resources) are
 *   left out. No triggers: the D1 triggers are enforced by Control's typed writers.
 */
export const CONTROL_ROLLOUT_STATUS_SCHEMA: readonly string[] = [
  `CREATE TABLE control_operations (
    operation_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
    environment_id TEXT COLLATE "C" NOT NULL,
    operation_kind TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued'
      CHECK (status IN ('queued', 'running', 'waiting_retry', 'succeeded', 'blocked', 'canceled')),
    requested_by_type TEXT NOT NULL
      CHECK (requested_by_type IN ('setup', 'admin', 'scheduler', 'reconciler')),
    requested_by_id TEXT,
    attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    next_attempt_at BIGINT,
    last_error_code TEXT,
    last_error_redacted TEXT,
    lock_owner TEXT,
    lock_expires_at BIGINT,
    fencing_token BIGINT NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
    release_id TEXT,
    release_stream_id TEXT,
    release_manifest_digest TEXT,
    created_at BIGINT NOT NULL,
    started_at BIGINT,
    completed_at BIGINT,
    updated_at BIGINT NOT NULL,
    retry_budget_started_at BIGINT,
    UNIQUE (environment_id, idempotency_key),
    UNIQUE (operation_id, environment_id),
    CHECK ((status IN ('succeeded', 'canceled') AND completed_at IS NOT NULL) OR
           status NOT IN ('succeeded', 'canceled')),
    CHECK ((release_id IS NULL AND release_stream_id IS NULL AND release_manifest_digest IS NULL) OR
           (release_id IS NOT NULL AND release_stream_id IS NOT NULL AND
            release_manifest_digest IS NOT NULL))
  )`,
  `CREATE INDEX idx_control_operations_environment
    ON control_operations(environment_id, created_at DESC)`,
  `CREATE TABLE control_operation_steps (
    operation_id TEXT COLLATE "C" NOT NULL,
    step_key TEXT NOT NULL,
    parent_step_key TEXT,
    display_order BIGINT NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'queued'
      CHECK (status IN ('queued', 'running', 'waiting_retry', 'succeeded', 'blocked', 'canceled',
                        'skipped', 'rolled_back')),
    attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    next_attempt_at BIGINT,
    last_error_code TEXT,
    last_error_redacted TEXT,
    observed_resource_id TEXT,
    progress_current BIGINT,
    progress_total BIGINT,
    started_at BIGINT,
    completed_at BIGINT,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (operation_id, step_key),
    FOREIGN KEY (operation_id) REFERENCES control_operations(operation_id) ON DELETE CASCADE,
    FOREIGN KEY (operation_id, parent_step_key)
      REFERENCES control_operation_steps(operation_id, step_key) DEFERRABLE INITIALLY DEFERRED,
    CHECK (progress_current IS NULL OR progress_current >= 0),
    CHECK (progress_total IS NULL OR progress_total >= 0),
    CHECK (progress_current IS NULL OR progress_total IS NULL OR progress_current <= progress_total)
  )`,
  `CREATE TABLE control_release_migration_rollouts (
    operation_id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
    environment_id TEXT COLLATE "C" NOT NULL,
    source_version TEXT,
    target_version TEXT NOT NULL,
    release_id TEXT NOT NULL,
    manifest_digest TEXT NOT NULL CHECK (manifest_digest ~ '^[0-9a-f]{64}$'),
    manifest_r2_object_key TEXT NOT NULL,
    database_execution TEXT NOT NULL CHECK (database_execution = 'setup_then_control'),
    worker_activation TEXT NOT NULL CHECK (worker_activation = 'after_required_databases'),
    admin_mutation_mode TEXT NOT NULL CHECK (admin_mutation_mode IN ('available', 'read_only')),
    handoff_state TEXT NOT NULL DEFAULT 'requested'
      CHECK (handoff_state IN (
        'requested', 'database_rollout', 'awaiting_setup', 'verifying', 'completed', 'blocked'
      )),
    active_environment_key TEXT NOT NULL,
    target_snapshot_at BIGINT,
    setup_resumed_at BIGINT,
    completed_at BIGINT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    expected_targets_json TEXT
      CHECK (
        expected_targets_json IS NULL OR (
          jsonb_typeof(expected_targets_json::jsonb) = 'array' AND
          length(expected_targets_json) <= 1048576
        )
      ),
    UNIQUE (environment_id, active_environment_key),
    UNIQUE (operation_id, environment_id),
    FOREIGN KEY (operation_id, environment_id)
      REFERENCES control_operations(operation_id, environment_id) ON DELETE CASCADE,
    CHECK (
      manifest_r2_object_key =
        'releases/' || release_id || '/' || manifest_digest || '/manifest.json'
    ),
    CHECK (
      (handoff_state = 'completed' AND completed_at IS NOT NULL AND
        active_environment_key = 'completed:' || operation_id) OR
      (handoff_state <> 'completed' AND completed_at IS NULL AND
        active_environment_key = environment_id)
    )
  )`,
  `CREATE TABLE control_release_migration_targets (
    operation_id TEXT COLLATE "C" NOT NULL,
    environment_id TEXT COLLATE "C" NOT NULL,
    target_id TEXT COLLATE "C" NOT NULL,
    target_kind TEXT NOT NULL CHECK (target_kind IN ('tenant_shard', 'lookup_shard')),
    shard_id TEXT NOT NULL,
    desired_resource_id TEXT NOT NULL,
    provider_database_id TEXT,
    binding_ref TEXT NOT NULL,
    stream_id TEXT NOT NULL CHECK (stream_id IN ('core-d1', 'pii-d1', 'lookup-d1')),
    release_id TEXT NOT NULL,
    manifest_digest TEXT NOT NULL CHECK (manifest_digest ~ '^[0-9a-f]{64}$'),
    state TEXT NOT NULL DEFAULT 'queued'
      CHECK (state IN ('queued', 'running', 'waiting_retry', 'succeeded', 'blocked')),
    attempt_count BIGINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    retry_budget_started_at BIGINT NOT NULL,
    next_attempt_at BIGINT,
    lease_owner TEXT,
    lease_expires_at BIGINT,
    fencing_token BIGINT NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
    expected_file_count BIGINT CHECK (expected_file_count IS NULL OR expected_file_count >= 0),
    applied_file_count BIGINT NOT NULL DEFAULT 0 CHECK (applied_file_count >= 0),
    skipped_file_count BIGINT NOT NULL DEFAULT 0 CHECK (skipped_file_count >= 0),
    response_loss_recoveries BIGINT NOT NULL DEFAULT 0 CHECK (response_loss_recoveries >= 0),
    last_filename TEXT,
    last_error_code TEXT,
    started_at BIGINT,
    completed_at BIGINT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (operation_id, target_id),
    UNIQUE (operation_id, desired_resource_id),
    FOREIGN KEY (operation_id, environment_id)
      REFERENCES control_release_migration_rollouts(operation_id, environment_id) ON DELETE CASCADE,
    CHECK (applied_file_count <= COALESCE(expected_file_count, applied_file_count)),
    CHECK (
      (state = 'succeeded' AND provider_database_id IS NOT NULL AND completed_at IS NOT NULL AND
        expected_file_count IS NOT NULL AND
        applied_file_count + skipped_file_count = expected_file_count) OR
      state <> 'succeeded'
    ),
    CHECK (
      (state = 'running' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL) OR
      state <> 'running'
    )
  )`,
  `CREATE INDEX idx_control_release_migration_targets_operation
    ON control_release_migration_targets(operation_id, state, target_id)`,
];
