/**
 * The one place a deploying or updating path makes sure its environment lock carries the
 * deployment token family id (`AUTHRIM_TOKEN_FAMILY_ID`) before any Worker configuration is
 * generated from it. A lock without one gets a newly generated id, saved right away; an existing
 * list is validated and kept (append-only rule: `assertTokenFamilyIdAppendOnly` guards merges).
 * The id is never printed.
 */

import { readFile } from 'node:fs/promises';
import { saveLockFile, type AuthrimLock } from './lock.js';
import { getEnvironmentPaths } from './paths.js';
import { WORKER_COMPONENTS } from './naming.js';
import { getMasterWranglerPath } from './wrangler-sync.js';
import {
  TOKEN_FAMILY_ID_MISMATCH,
  ensureLockTokenFamilyId,
  parseGeneratedTokenFamilyId,
} from './token-family-id.js';

/**
 * Like `ensureLockTokenFamilyId` for a provisioning path that writes its Worker configurations
 * before it saves the lock: a lock without a family id first recovers the one an interrupted
 * earlier run already wrote into the master configurations (the id is only generated when none
 * did), so a retry keeps the same id instead of tripping the append-only check. Master
 * configurations that carry different lists are refused (`token_family_id_mismatch`).
 */
export async function ensureLockTokenFamilyIdRecovered<L extends AuthrimLock>(
  lock: L,
  options: { baseDir: string; env: string }
): Promise<L> {
  if (lock.tokenFamilyId !== undefined) return ensureLockTokenFamilyId(lock).lock;
  const envPaths = getEnvironmentPaths({ baseDir: options.baseDir, env: options.env });
  let recovered: string | undefined;
  for (const component of WORKER_COMPONENTS) {
    let content: string;
    try {
      content = await readFile(getMasterWranglerPath(envPaths, component), 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const found = parseGeneratedTokenFamilyId(content, options.env);
    if (found === undefined) continue;
    if (recovered !== undefined && recovered !== found) throw new Error(TOKEN_FAMILY_ID_MISMATCH);
    recovered = found;
  }
  return ensureLockTokenFamilyId(
    recovered === undefined ? lock : { ...lock, tokenFamilyId: recovered }
  ).lock;
}

export async function ensureLockTokenFamilyIdPersisted<L extends AuthrimLock>(
  lock: L,
  lockPath: string | undefined,
  options: { dryRun?: boolean } = {}
): Promise<L> {
  const family = ensureLockTokenFamilyId(lock);
  if (!family.generated) return lock;
  if (!options.dryRun) {
    if (!lockPath) throw new Error('token_family_id_lock_path_required');
    await saveLockFile(family.lock, lockPath);
  }
  return family.lock;
}

/**
 * Resource ids that do not come from `buildResourceIdsFromLock` (`toResourceIds` of freshly
 * provisioned resources) carry no family id; the generated configurations must still emit the one
 * the lock keeps, or a retry would see the earlier id removed (`token_family_id_mismatch`).
 */
export function withLockTokenFamilyId<R extends object>(
  resourceIds: R,
  lock: { tokenFamilyId?: string }
): R & { tokenFamilyId?: string } {
  return lock.tokenFamilyId === undefined
    ? resourceIds
    : { ...resourceIds, tokenFamilyId: lock.tokenFamilyId };
}
