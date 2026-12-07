import { describe, expect, it } from 'vitest';
import type { LogArchiveQueryPort } from '../log-archive-query-port';
import { createCurrentIcebergReader, createLogIcebergReadPort } from '../log-iceberg-read';

describe('LogArchiveQueryPort', () => {
  it('has the current Iceberg reader as its default implementation', () => {
    // The factory is typed as the port; the alias must be the very same function.
    const factory: (...args: Parameters<typeof createLogIcebergReadPort>) => LogArchiveQueryPort =
      createCurrentIcebergReader;
    expect(factory).toBe(createLogIcebergReadPort);
  });

  it('exposes exactly the four read operations the log views use', () => {
    // Building the reader only creates closures; no port is touched until an operation runs.
    const reader: LogArchiveQueryPort = createCurrentIcebergReader({}, {} as never, {} as never);
    expect(Object.keys(reader).sort()).toEqual([
      'countDataset',
      'loadProtectedDetail',
      'readDataset',
      'readNewestFirstPage',
    ]);
  });
});
