import type { DatabaseAdapter } from '@authrim/ar-lib-core';

/**
 * A D1 binding prepares statements; an adapter a runtime passes in its place runs queries.
 *
 * Kept local to ar-management (a type-only import from ar-lib-core) so that modules sharing it
 * do not gain a new runtime import from ar-lib-core.
 */
export function isDirectoryAdapter(source: unknown): source is DatabaseAdapter {
  if (!source || typeof source !== 'object') return false;
  const candidate = source as { prepare?: unknown; query?: unknown; queryOne?: unknown };
  return (
    typeof candidate.prepare !== 'function' &&
    typeof candidate.query === 'function' &&
    typeof candidate.queryOne === 'function'
  );
}
