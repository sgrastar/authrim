import type {
  LogIcebergDatasetCountResult,
  LogIcebergDatasetReadResult,
  LogIcebergNewestFirstInput,
  LogIcebergNewestFirstResult,
  LogIcebergReadScope,
} from './log-iceberg-read';

/**
 * What the log views need from the archive, independent of how it is read. The current Iceberg
 * reader is the default implementation; another engine can sit behind the same contract.
 *
 * Every implementation must keep the reader's guarantees: the caller has already authorized the
 * tenant and dataset, a row of another tenant is never returned, and sensitive detail stays
 * encrypted until `loadProtectedDetail`.
 */
export interface LogArchiveQueryPort {
  readDataset(input: LogIcebergReadScope): Promise<LogIcebergDatasetReadResult>;
  /**
   * How many rows `readDataset` would return for the scope, without decrypting or keeping them:
   * the same tenant, window, expiry, erasure and publication rules, counted up to
   * `LOG_ICEBERG_COUNT_MAX_ROWS` (`atLeast` then says the count is a floor).
   */
  countDataset(input: LogIcebergReadScope): Promise<LogIcebergDatasetCountResult>;
  /** Null when this deployment or dataset cannot be read newest first (read the window instead). */
  readNewestFirstPage(
    input: LogIcebergNewestFirstInput
  ): Promise<LogIcebergNewestFirstResult | null>;
  /** The endpoint must verify its additional before/after/reason permission first. */
  loadProtectedDetail(
    input: LogIcebergReadScope & { eventId: string }
  ): Promise<Record<string, unknown> | null>;
}
