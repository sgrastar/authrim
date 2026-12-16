import type { DatabaseAdapter } from '../../db';
import { beginGroupInputBoundary, settleGroupInputBoundary } from '../../db/group-input-mutations';
/** Cross-database writes are not atomic. Keep membership readers fenced until the complete write settles. */
export async function withGroupInputWrite<T>(
  db: DatabaseAdapter,
  tenantId: string,
  userId: string,
  operation: string,
  write: () => Promise<T>
): Promise<T> {
  const id = crypto.randomUUID();
  const scope = { id, tenantId, userId };
  await beginGroupInputBoundary(db, { ...scope, operation, createdAt: Date.now() });
  try {
    const result = await write();
    await settleGroupInputBoundary(db, scope, 'completed');
    return result;
  } catch (error) {
    await settleGroupInputBoundary(db, scope, 'failed');
    throw error;
  }
}

/** How a boundary was settled, as its settle statement confirmed it (`unknown`: not confirmed). */
export type GroupInputBoundaryReport = 'completed' | 'failed' | 'unknown';

/**
 * withGroupInputWrite for a write that reports its own result instead of throwing on a partial
 * one: the same boundary, settled `completed` when `settle(result)` says the write completed as
 * asked, else `failed` (kept until an operator accepts it, as withGroupInputWrite leaves a write
 * that threw). The settle is reported, never thrown: a `completed` that cannot be confirmed is
 * followed by `failed` as withGroupInputWrite does and reported `unknown`; a `failed` that cannot
 * be confirmed is `unknown` too. A write that throws settles `failed` and rethrows, as before.
 */
export async function withGroupInputWriteReporting<T>(
  db: DatabaseAdapter,
  tenantId: string,
  userId: string,
  operation: string,
  write: () => Promise<T>,
  settle: (result: T) => 'completed' | 'failed'
): Promise<{ result: T; boundary: GroupInputBoundaryReport }> {
  const id = crypto.randomUUID();
  const scope = { id, tenantId, userId };
  await beginGroupInputBoundary(db, { ...scope, operation, createdAt: Date.now() });
  let result: T;
  try {
    result = await write();
  } catch (error) {
    await settleGroupInputBoundary(db, scope, 'failed');
    throw error;
  }
  const settleAs = async (outcome: 'completed' | 'failed'): Promise<boolean> => {
    try {
      await settleGroupInputBoundary(db, scope, outcome);
      return true;
    } catch {
      return false;
    }
  };
  if (settle(result) === 'failed')
    return { result, boundary: (await settleAs('failed')) ? 'failed' : 'unknown' };
  if (await settleAs('completed')) return { result, boundary: 'completed' };
  // A `completed` without its acknowledgement may have committed: the `failed` that follows (as
  // withGroupInputWrite settles it) then changes nothing, so neither state is confirmed.
  await settleAs('failed');
  return { result, boundary: 'unknown' };
}
