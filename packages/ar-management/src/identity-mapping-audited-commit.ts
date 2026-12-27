/**
 * What a change of an attribute mapping commits with, where the deployment asks for it
 * (`ADMIN_SETTINGS_AUDIT_CO_COMMIT=enabled`, the AWS runtime): its audit record and, when the
 * tenant's sign-ins are judged by the rows it changes, the fence of the sign-ins. The mapping
 * rows, the record and the fence are all in the Admin database, so they are one batch: all of it,
 * or nothing. Elsewhere (Cloudflare) there is no commit to give: the change is made and its record
 * written after it.
 *
 * This relies on the adapter rolling the whole batch back when `expectedRowsAffected` does not
 * hold, as the PostgreSQL adapter does. The D1 adapter reports the mismatch only after its batch
 * has committed, which is why it stays behind the switch.
 */
import type { Context } from 'hono';
import {
  batchWasRolledBack,
  type AdminSignInRowChange,
  type Env,
  markIdempotentResponseRetryable,
  type PreparedStatement,
} from '@authrim/ar-lib-core';
import { adminAuditCoCommitEnabled } from './admin-audited-mutation';
import { prepareAdminOperationAudit, type AdminOperationAuditInput } from './admin-operation-audit';
import { CHANGE_WOULD_STOP_SIGN_IN, judgeMappingChange } from './aws-admin-settings-save-guard';
import { conflict, IdentityMappingControlPlaneError } from './identity-mapping-control-plane';

/** The statements around the change's own in its batch, and what is asked once it has run. */
export interface PreparedMappingChangeCommit {
  readonly first: readonly PreparedStatement[];
  readonly last: readonly PreparedStatement[];
  /** Whether the failed batch changed nothing because another judged change committed first. */
  overtaken(this: void, error: unknown): Promise<boolean>;
  /** Reads the record back once the batch has committed; throws when it is not there. */
  confirm(this: void): Promise<void>;
}

export interface MappingChangeCommit {
  /**
   * Asked just before the batch, with what it leaves in the rows a sign-in reads its mapping from
   * (none: no sign-in is judged by the change). Throws the refusal of a change that would stop a
   * tenant's sign-in, and a conflict while another judged change is still being made. Both hold
   * only for now, so the answer is marked as one a repeat of the request is not given again
   * (`isResponseMarkedRetryable`), as is that of a change that was `overtaken`. The replay
   * protection goes by the mark once the route has said that nothing of the request is left.
   */
  prepare(changes: readonly AdminSignInRowChange[]): Promise<PreparedMappingChangeCommit>;
}

type AdminContext = Context<{ Bindings: Env }>;

/** The commit of a change of `ownerTenantId`'s mappings with `record`; undefined: made alone. */
export function mappingChangeCommit(
  c: AdminContext,
  ownerTenantId: string,
  record: Omit<AdminOperationAuditInput, 'endUser'>
): MappingChangeCommit | undefined {
  if (!adminAuditCoCommitEnabled(c.env)) return undefined;
  return {
    prepare: async (changes) => {
      const judged =
        changes.length > 0 ? await judgeMappingChange(c.env, ownerTenantId, changes) : {};
      if (judged.refusal !== undefined || judged.conflict) markIdempotentResponseRetryable(c);
      if (judged.refusal !== undefined)
        throw new IdentityMappingControlPlaneError(
          CHANGE_WOULD_STOP_SIGN_IN,
          400,
          'invalid_request',
          { reason: judged.refusal }
        );
      if (judged.conflict)
        throw conflict('Another change is still being made; nothing was changed');
      const audit = await prepareAdminOperationAudit(c, { ...record, result: 'success' });
      const { fence } = judged;
      return {
        first: fence?.statements ?? [],
        last: audit.statements,
        overtaken: async (error) => {
          const moved =
            fence !== undefined &&
            batchWasRolledBack(error) &&
            (await fence.moved().catch(() => false));
          if (moved) markIdempotentResponseRetryable(c);
          return moved;
        },
        confirm: audit.confirm,
      };
    },
  };
}
