-- Hot -> cold log archive transfer. One marker per (hot table, cold table, UTC day): a day is read
-- from the cold table only once it is 'complete'; until then the hot table stays the source.
CREATE TABLE log_archive_cold_day_markers (
  hot_table_uuid TEXT NOT NULL,
  cold_table_uuid TEXT NOT NULL,
  day_start_ms INTEGER NOT NULL CHECK (day_start_ms >= 0 AND day_start_ms % 86400000 = 0),
  state TEXT NOT NULL CHECK (state IN ('copying', 'complete')),
  -- Eligible hot rows of the day seen so far (copied now or already in the cold table).
  rows_expected INTEGER NOT NULL DEFAULT 0 CHECK (rows_expected >= 0),
  -- Resume point: the last scope (tenant x dataset) of the day that was fully handled.
  cursor TEXT NOT NULL DEFAULT '' CHECK (length(cursor) <= 512),
  completed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (hot_table_uuid, cold_table_uuid, day_start_ms)
) STRICT;

CREATE INDEX idx_log_archive_cold_day_markers_state
  ON log_archive_cold_day_markers(hot_table_uuid, cold_table_uuid, state, day_start_ms);

-- Journal of the cold writer's batches (idempotency, recovery pins and the fence).
CREATE TABLE log_archive_cold_batches (
  id TEXT NOT NULL PRIMARY KEY,
  cold_table_uuid TEXT NOT NULL,
  day_start_ms INTEGER NOT NULL CHECK (day_start_ms >= 0 AND day_start_ms % 86400000 = 0),
  bucket INTEGER NOT NULL CHECK (bucket >= 0 AND bucket < 32),
  record_count INTEGER NOT NULL CHECK (record_count > 0),
  state TEXT NOT NULL CHECK (state IN ('planned', 'committed')),
  checkpoint_json TEXT NOT NULL CHECK (json_valid(checkpoint_json)),
  receipt_json TEXT CHECK (receipt_json IS NULL OR json_valid(receipt_json)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_log_archive_cold_batches_day
  ON log_archive_cold_batches(cold_table_uuid, day_start_ms, bucket);
