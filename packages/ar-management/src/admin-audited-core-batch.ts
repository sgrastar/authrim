/**
 * One Core batch of the Admin API and its audit record, for the writes that are a single batch
 * (service flows, their assignments, screens, consent statements).
 *
 * Where the deployment records such writes between an intent and an outcome
 * (admin-directory-audited-mutation.ts), the batch commits with that protocol's marker and the
 * outcome is the audit record. Elsewhere the batch commits first and the record is written after
 * it; a record that must not be lost and cannot be written is then the caller's failure.
 *
 * A statement whose `expectedRowsAffected` does not hold is "not applied" (the row was gone,
 * protected, or changed in between), which the caller answers as a conflict. With the protocol it
 * is recorded as a failed attempt.
 *
 * A batch that carries a fence whose move was lost to another judged write is "not applied" too:
 * nothing was written, not even the attempt.
 *
 * The protocol's marker is written unconditionally, so it relies on the adapter rolling the whole
 * batch back on such a mismatch (PostgreSQL and the SQLite adapter do). The D1 adapter reports the
 * mismatch only after its batch has committed: callers therefore put `expectedRowsAffected` only
 * on statements that write nothing when they do not apply, which keeps the path without the
 * protocol correct there, and the protocol must not be enabled over D1 as it stands.
 */
import type { Context } from 'hono';
import type {
  DatabaseAdapter,
  Env,
  OutsideWriteFence,
  PreparedStatement,
} from '@authrim/ar-lib-core';
import {
  ADMIN_DIRECTORY_ACTIONS,
  AdminDirectoryFenceLostError,
  adminDirectoryAuditCoCommitEnabled,
  runAdminDirectoryAuditedWrite,
  type AdminDirectoryAction,
} from './admin-directory-audited-mutation';
import { recordAdminOperationAudit } from './admin-operation-audit';

type AdminContext = Context<{ Bindings: Env }>;

/** The adapter's answer when a batch statement's `expectedRowsAffected` did not hold (rolled back). */
export const BATCH_ROWS_AFFECTED_MISMATCH = 'database_batch_rows_affected_mismatch';

export interface AuditedCoreBatchInput {
  action: AdminDirectoryAction;
  resourceId: string;
  core: DatabaseAdapter;
  statements: PreparedStatement[];
  metadata: Record<string, unknown>;
  /** From `judgeSignInChange`: given only where the protocol is on. */
  fence?: OutsideWriteFence;
}

/**
 * Runs the batch and records it. Answers whether it applied; any other failure of the batch is
 * thrown as the adapter threw it (with the protocol, after the attempt was recorded as failed).
 */
export async function runAuditedCoreBatch(
  c: AdminContext,
  input: AuditedCoreBatchInput
): Promise<{ applied: boolean }> {
  const batch = async (statements: PreparedStatement[]): Promise<boolean> => {
    try {
      await input.core.batch(statements);
      return true;
    } catch (error) {
      if (error instanceof Error && error.message === BATCH_ROWS_AFFECTED_MISMATCH) return false;
      throw error;
    }
  };
  if (adminDirectoryAuditCoCommitEnabled(c.env)) {
    const applied = await runAdminDirectoryAuditedWrite(c, {
      fence: input.fence,
      action: input.action,
      resourceId: input.resourceId,
      core: input.core,
      intentMetadata: input.metadata,
      change: async (marker) => {
        const done = await batch([...input.statements, marker().statement]);
        return { value: done, applied: done, metadata: input.metadata };
      },
    }).catch((error: unknown) => {
      if (error instanceof AdminDirectoryFenceLostError) return false;
      throw error;
    });
    return { applied };
  }
  if (!(await batch(input.statements))) return { applied: false };
  await recordAdminOperationAudit(c, {
    action: input.action,
    resourceType: ADMIN_DIRECTORY_ACTIONS[input.action].resourceType,
    resourceId: input.resourceId,
    metadata: input.metadata,
  });
  return { applied: true };
}
