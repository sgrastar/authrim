-- Late rows of a completed day. A day becomes 'complete' once every row the hot table held when
-- its scopes were read is in the cold table; rows delivered to the hot table afterwards are copied
-- by a later pass that reads only the hot data manifests committed since the day was read.
--   hot_scan_at: commit time (ms) of the hot snapshot the day's read started from, i.e. the oldest
--     snapshot whose rows may not all have been copied yet. NULL = unknown (a day completed before
--     this column existed, or a restarted copy): the next pass reads the whole day again.
--   recopied_at: when the last such pass finished (NULL = never).
ALTER TABLE log_archive_cold_day_markers ADD COLUMN hot_scan_at INTEGER;
ALTER TABLE log_archive_cold_day_markers ADD COLUMN recopied_at INTEGER;
