/**
 * The refusal of a settings save, or of a change of a service flow, its assignment, a screen, an
 * app or an attribute mapping, that would stop a tenant's sign-in, where the deployment's
 * sign-in runtime serves only some settings: it answers 503 for a tenant whose settings ask for
 * more, and administrators sign in through it too. Only where the deployment composes the check
 * (`ADMIN_SETTINGS_SAVE_GUARD`, set by the AWS runtime's admin Env for the profiles that save
 * settings; unset on Cloudflare, where this does nothing).
 *
 * The check is asked with the documents the save would leave, before anything is written, and on a
 * dry run too. A refused save answers 400 `aws_admin_settings_would_stop_sign_in` with the code
 * of what would stop the sign-in as `reason`; a refused change
 * `aws_admin_change_would_stop_sign_in`, asked through `ADMIN_SIGN_IN_CHANGE_GUARD`.
 */
import type {
  AdminSignInRowChange,
  CategoryName,
  Env,
  OutsideWriteFence,
  SettingScope,
  SettingsManager,
  SettingsPatchRequest,
  SettingsWriteFence,
} from '@authrim/ar-lib-core';
import { ConflictError, SETTINGS_FENCE_MOVED, settingsParentScopes } from '@authrim/ar-lib-core';
import { adminAuditCoCommitEnabled } from './admin-audited-mutation';
import {
  adminDirectoryAuditCoCommitEnabled,
  adminDirectoryWriteDecided,
} from './admin-directory-audited-mutation';

export const SETTINGS_WOULD_STOP_SIGN_IN = 'aws_admin_settings_would_stop_sign_in';
export const CHANGE_WOULD_STOP_SIGN_IN = 'aws_admin_change_would_stop_sign_in';

/**
 * Whether the save (of one category, or of several saved together) must be refused, and the fence
 * it must commit with when it need not be: pass `fence` to the save itself, which answers a
 * conflict when another judged save came first. Neither where nothing is judged; no fence for a
 * dry run. Saves nothing. A version conflict is thrown as the save itself would throw it, also
 * while a judged change of the Core database is still being made and nothing can be judged.
 */
export async function judgeSettingsSave(input: {
  env: Pick<Env, 'ADMIN_SETTINGS_SAVE_GUARD'>;
  manager: Pick<SettingsManager, 'patch'>;
  scope: SettingScope;
  changes: ReadonlyArray<{ category: CategoryName; body: SettingsPatchRequest }>;
  actor: string;
  dryRun?: boolean;
}): Promise<{ refusal?: string; fence?: SettingsWriteFence }> {
  const guard = input.env.ADMIN_SETTINGS_SAVE_GUARD;
  if (guard === undefined) return {};
  const { manager, scope } = input;
  const candidates = input.changes.map(({ category, body }) => ({
    category,
    scope,
    document: async () => {
      // What the save would leave, without the operations the manager rejects.
      const { candidate } = await manager.patch(category, scope, body, input.actor, {
        parents: settingsParentScopes(category, scope),
        dryRun: true,
      });
      // A dry run always gives its documents; without them the save cannot be judged.
      if (!candidate) throw new Error('settings_save_candidate_missing');
      return candidate.after;
    },
  }));
  const answer = await guard(candidates, {
    dryRun: input.dryRun === true,
    writeDecided: adminDirectoryWriteDecided,
  });
  if (answer === null) return {};
  if ('conflict' in answer) {
    // A save of an older version is told so, as it would be otherwise.
    for (const candidate of candidates) await candidate.document();
    throw new ConflictError(SETTINGS_FENCE_MOVED, {
      currentVersion: input.changes[0]?.body.ifMatch ?? '',
    });
  }
  return 'refusal' in answer ? { refusal: answer.refusal } : { fence: answer.commitWith };
}

/**
 * The same for a write of the Core database, given the changes it would make to the rows a tenant
 * signs in with: `refusal`, `conflict` (another judged write is still being made: answered as the
 * route's own conflict), or the fence to pass to the write's audit protocol. None of them where
 * the changes touch nothing a sign-in is judged by; `changes` is not even called without the guard.
 * Writes nothing.
 */
export async function judgeSignInChange(
  env: Pick<Env, 'ADMIN_SIGN_IN_CHANGE_GUARD' | 'ADMIN_DIRECTORY_AUDIT_CO_COMMIT'>,
  tenantId: string,
  changes: () => readonly AdminSignInRowChange[]
): Promise<{ refusal?: string; conflict?: true; fence?: OutsideWriteFence }> {
  const guard = env.ADMIN_SIGN_IN_CHANGE_GUARD;
  if (guard === undefined) return {};
  // The fence moves with the protocol's intent; without the protocol nothing would move it.
  if (!adminDirectoryAuditCoCommitEnabled(env))
    throw new Error('admin_sign_in_guard_misconfigured');
  const writeDecided = adminDirectoryWriteDecided;
  const answer = await guard({ tenantId, changes: changes(), writeDecided });
  if (answer === null) return {};
  if ('commitWith' in answer) return { fence: answer.commitWith };
  return answer;
}

/**
 * The same for a change of attribute mapping rows, which are in the Admin database as the fence is:
 * it is passed to the change's own batch. `ownerTenantId` is the owner of the rows; the platform's
 * are judged for every tenant.
 */
export async function judgeMappingChange(
  env: Pick<Env, 'ADMIN_SIGN_IN_CHANGE_GUARD' | 'ADMIN_SETTINGS_AUDIT_CO_COMMIT'>,
  ownerTenantId: string,
  changes: readonly AdminSignInRowChange[]
): Promise<{ refusal?: string; conflict?: true; fence?: SettingsWriteFence }> {
  const guard = env.ADMIN_SIGN_IN_CHANGE_GUARD;
  if (guard === undefined) return {};
  // Without the co-commit the fence would be in no batch.
  if (!adminAuditCoCommitEnabled(env)) throw new Error('admin_sign_in_guard_misconfigured');
  const answer = await guard({
    tenantId: ownerTenantId,
    changes,
    writeDecided: adminDirectoryWriteDecided,
  });
  if (answer === null) return {};
  if ('commitWith' in answer) return { fence: answer.commitWith };
  return answer;
}

/** The body of the refusal; `reason` is the check's code. */
export function settingsWouldStopSignInBody(
  reason: string,
  description: string = SETTINGS_WOULD_STOP_SIGN_IN
) {
  return {
    error: 'invalid_request',
    error_description: description,
    reason,
  };
}

/** The same for a change of Core rows. */
export const changeWouldStopSignInBody = (reason: string) =>
  settingsWouldStopSignInBody(reason, CHANGE_WOULD_STOP_SIGN_IN);
