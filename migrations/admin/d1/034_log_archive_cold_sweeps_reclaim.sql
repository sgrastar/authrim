-- Physical clean-up of the cold archive: a finished erasure sweep only counts once the reaper has
-- expired every snapshot older than the one the sweep finished at and deleted the objects no
-- remaining snapshot names. reclaimed_snapshot_id is that snapshot ('none' for a table that had
-- none). reclaimed_sequence is the cold table's last sequence number at that point: it only grows,
-- so a lower number later means the table was restored to an older state and the sweep reopens.
ALTER TABLE log_archive_cold_sweeps ADD COLUMN reclaimed_snapshot_id TEXT;
ALTER TABLE log_archive_cold_sweeps ADD COLUMN reclaimed_sequence INTEGER;
