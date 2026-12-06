-- Cold log archive sweeps: removal of expired rows and of erased subjects from the cold table.
-- 'expiry' has one row per cold table and repeats; 'erasure' has one row per subject erasure and
-- the erasure job completes only when its sweep is 'completed'.
CREATE TABLE log_archive_cold_sweeps (
  id TEXT NOT NULL PRIMARY KEY,
  cold_table_uuid TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('expiry', 'erasure')),
  -- erasure only: the subject erasure job this sweep belongs to and what it removes.
  erasure_id TEXT,
  tenant_key TEXT,
  source_dataset TEXT,
  subject_id TEXT,
  -- erasure only: when the permanent deny was committed (the erasure job's created_at).
  denied_at INTEGER,
  state TEXT NOT NULL CHECK (state IN ('pending', 'sweeping', 'completed')),
  -- Database clock at the start of the run that began the current pass. An erasure pass counts
  -- only when its run started after the deny (so no earlier transfer run is still in flight).
  pass_started_at INTEGER,
  -- Resume point of the current pass: every file up to and including (day, bucket, path) was
  -- looked at and holds nothing to remove (day = UTC midnight; -1 = nothing yet).
  cursor_day INTEGER NOT NULL DEFAULT -1 CHECK (cursor_day >= -1),
  cursor_bucket INTEGER NOT NULL DEFAULT -1 CHECK (cursor_bucket >= -1 AND cursor_bucket < 32),
  cursor_path TEXT NOT NULL DEFAULT '' CHECK (length(cursor_path) <= 1024),
  -- Cold snapshot the cursor was saved at. Another writer (a compaction) may have replaced the
  -- files since; then the partition at the cursor is looked at again from its first file.
  cursor_snapshot TEXT,
  cursor_partition_hash TEXT,
  -- Cold snapshot current when the sweep completed. If it is no longer an ancestor of the cold
  -- table (the table was restored to an older state) the sweep is reopened.
  completed_snapshot_id TEXT,
  removed_rows INTEGER NOT NULL DEFAULT 0 CHECK (removed_rows >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (
    (kind = 'erasure' AND erasure_id IS NOT NULL AND tenant_key IS NOT NULL
      AND source_dataset IS NOT NULL AND subject_id IS NOT NULL AND denied_at IS NOT NULL)
    OR (kind = 'expiry' AND erasure_id IS NULL)
  )
) STRICT;

CREATE INDEX idx_log_archive_cold_sweeps_open
  ON log_archive_cold_sweeps(cold_table_uuid, kind, state, created_at);
