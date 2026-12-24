/**
 * The refusal of a change to the human verification settings where the deployment has no plugin
 * subsystem to carry it out: a provider's configuration and its projection to the login runtime
 * live there, so a saved change would reach nothing. Only where the deployment composes it
 * (`ADMIN_HUMAN_VERIFICATION_SETTINGS_RESTRICTIONS`, set by the AWS runtime's admin Env for the
 * profiles that save settings; unset on Cloudflare, where this does nothing).
 *
 * A settings save (tenant or platform) that would change the effective value of any
 * `authentication-methods.human_verification.*` setting answers 400
 * `aws_admin_human_verification_settings_unsupported`, decided before anything is written and on
 * a dry run too. "Change" compares values, not keys: a request that repeats the value that holds
 * now, clears one that is not set, or copies an inherited one (as the first save of the Default
 * method profile does) goes through.
 *
 * The same holds for a named method profile and a tenant's copy of a platform one, which hold
 * their values outside the settings documents: one is refused, with the same code and before
 * anything is written, when the values it would hold differ in any of these settings, a missing
 * one included, from what it holds now. A new copy starts from the platform profile's values. A
 * new profile holds none yet: it may leave them out, or repeat what the tenant's Default holds (a
 * profile made from the Default carries all of its values). Removing one is never refused.
 */
import type { SettingScope, SettingsManager, SettingsPatchRequest } from '@authrim/ar-lib-core';
import {
  DISABLED_MARKER,
  HUMAN_VERIFICATION_SETTING_PREFIX,
  settingsParentScopes,
  type Env,
} from '@authrim/ar-lib-core';
import { patchTouchesHumanVerification } from './human-verification-guards';

/** The one value of `ADMIN_HUMAN_VERIFICATION_SETTINGS_RESTRICTIONS` that turns this refusal on. */
export const ADMIN_HUMAN_VERIFICATION_SETTINGS_REFUSE_CHANGES = 'refuse_changes';

export const HUMAN_VERIFICATION_SETTINGS_UNSUPPORTED =
  'aws_admin_human_verification_settings_unsupported';

type RestrictionEnv = Pick<Env, 'ADMIN_HUMAN_VERIFICATION_SETTINGS_RESTRICTIONS'>;

/**
 * Whether this deployment refuses these changes. Any value other than the known one throws, so the
 * save fails (closed) with nothing written.
 */
export function humanVerificationSettingsRestricted(env: RestrictionEnv): boolean {
  const mode = env.ADMIN_HUMAN_VERIFICATION_SETTINGS_RESTRICTIONS;
  if (mode === undefined) return false;
  if (mode === ADMIN_HUMAN_VERIFICATION_SETTINGS_REFUSE_CHANGES) return true;
  throw new Error('admin_human_verification_settings_restrictions_invalid');
}

/**
 * Whether values for a named method profile or a tenant's copy must be refused: the deployment
 * restricts these settings and one of them would differ from `held`, what the profile or copy
 * holds now.
 */
export function refusesHumanVerificationProfileChange(
  env: RestrictionEnv,
  held: Readonly<Record<string, unknown>>,
  values: Readonly<Record<string, unknown>>
): boolean {
  if (!humanVerificationSettingsRestricted(env)) return false;
  return [...new Set([...Object.keys(held), ...Object.keys(values)])]
    .filter((key) => key.startsWith(HUMAN_VERIFICATION_SETTING_PREFIX))
    .some((key) => JSON.stringify(held[key]) !== JSON.stringify(values[key]));
}

/**
 * Whether the values of a new method profile must be refused: the deployment restricts these
 * settings and the values name one that differs from the tenant's Default. `readDefault` is asked
 * only when they name one.
 */
export async function refusesHumanVerificationInNewProfile(
  env: RestrictionEnv,
  values: Readonly<Record<string, unknown>>,
  readDefault: () => Promise<Readonly<Record<string, unknown>>>
): Promise<boolean> {
  if (!humanVerificationSettingsRestricted(env)) return false;
  const named = Object.keys(values).filter((key) =>
    key.startsWith(HUMAN_VERIFICATION_SETTING_PREFIX)
  );
  if (named.length === 0) return false;
  const held = await readDefault();
  return named.some((key) => JSON.stringify(held[key]) !== JSON.stringify(values[key]));
}

/** The value a scope's own document gives a key, else the inherited one. */
function effective(
  document: Readonly<Record<string, unknown>>,
  inherited: Readonly<Record<string, unknown>>,
  key: string
): unknown {
  const own = document[key];
  if (own === undefined) return inherited[key];
  return own === DISABLED_MARKER ? false : own;
}

/**
 * Whether the save must be refused: the deployment restricts these settings and the request would
 * change one. Reads only. A version conflict is thrown as the save itself would throw it.
 */
export async function refusesHumanVerificationSettingsChange(input: {
  env: RestrictionEnv;
  manager: Pick<SettingsManager, 'getAll' | 'patch'>;
  category: string;
  scope: SettingScope;
  body: SettingsPatchRequest;
  actor: string;
}): Promise<boolean> {
  const { manager, category, scope, body } = input;
  if (category !== 'authentication-methods') return false;
  if (!humanVerificationSettingsRestricted(input.env)) return false;
  if (!patchTouchesHumanVerification(body)) return false;
  const parents = settingsParentScopes(category, scope);
  // What the save would leave, without the operations the manager rejects.
  const { candidate } = await manager.patch(category, scope, body, input.actor, {
    parents,
    dryRun: true,
  });
  // A dry run always gives its documents; without them the change cannot be judged.
  if (!candidate) return true;
  const { inherited } = await manager.getAll(category, scope, { parents });
  return [...new Set([...Object.keys(candidate.before), ...Object.keys(candidate.after)])]
    .filter((key) => key.startsWith(HUMAN_VERIFICATION_SETTING_PREFIX))
    .some(
      (key) =>
        JSON.stringify(effective(candidate.before, inherited.values, key)) !==
        JSON.stringify(effective(candidate.after, inherited.values, key))
    );
}
