/**
 * The refusal of a settings save that would stop a tenant's sign-in, where the deployment's
 * sign-in runtime serves only some settings: it answers 503 for a tenant whose settings ask for
 * more, and administrators sign in through it too. Only where the deployment composes the check
 * (`ADMIN_SETTINGS_SAVE_GUARD`, set by the AWS runtime's admin Env for the profiles that save
 * settings; unset on Cloudflare, where this does nothing).
 *
 * The check is asked with the documents the save would leave, before anything is written, and on a
 * dry run too. A refused save answers 400 `aws_admin_settings_would_stop_sign_in` with the code
 * of what would stop the sign-in as `reason`.
 */
import type {
  CategoryName,
  Env,
  SettingScope,
  SettingsManager,
  SettingsPatchRequest,
  SettingsWriteFence,
} from '@authrim/ar-lib-core';
import { settingsParentScopes } from '@authrim/ar-lib-core';

export const SETTINGS_WOULD_STOP_SIGN_IN = 'aws_admin_settings_would_stop_sign_in';

/**
 * Whether the save (of one category, or of several saved together) must be refused, and the fence
 * it must commit with when it need not be: pass `fence` to the save itself, which answers a
 * conflict when another judged save came first. Neither where nothing is judged; no fence for a
 * dry run. Saves nothing. A version conflict is thrown as the save itself would throw it.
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
  const answer = await guard(
    input.changes.map(({ category, body }) => ({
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
    })),
    { dryRun: input.dryRun === true }
  );
  if (answer === null) return {};
  return 'refusal' in answer ? { refusal: answer.refusal } : { fence: answer.commitWith };
}

/** The body of the refusal; `reason` is the check's code. */
export function settingsWouldStopSignInBody(reason: string) {
  return {
    error: 'invalid_request',
    error_description: SETTINGS_WOULD_STOP_SIGN_IN,
    reason,
  };
}
