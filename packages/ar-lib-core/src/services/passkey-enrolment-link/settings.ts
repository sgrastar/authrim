/**
 * The tenant's `credential-enrolment` settings (tenant, platform, env, default), as issue and
 * consume use them.
 */
import {
  CREDENTIAL_ENROLMENT_DEFAULTS,
  CREDENTIAL_ENROLMENT_SETTINGS_META,
} from '../../types/settings/credential-enrolment';
import { resolveEffectiveSettings, type EffectiveSettingsEnv } from '../effective-settings';
import { EnrolmentSettingsUnavailableError } from './types';

const TTL_KEY = 'credential-enrolment.link_ttl_seconds';
const FENCE_KEY = 'credential-enrolment.min_issued_at_ms';

function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

/**
 * How long a new link stays usable, in seconds. A stored value outside the range (which the
 * settings API does not accept) gives the default. When the settings cannot be read the shortest
 * allowed lifetime applies: a tenant that shortened it must not get a longer one from an outage.
 */
export async function resolveEnrolmentLinkTtlSeconds(
  env: EffectiveSettingsEnv,
  tenantId: string
): Promise<number> {
  const meta = CREDENTIAL_ENROLMENT_SETTINGS_META[TTL_KEY];
  const fallback = CREDENTIAL_ENROLMENT_DEFAULTS[TTL_KEY];
  const min = meta.min ?? fallback;
  try {
    const values = await resolveEffectiveSettings(env, 'credential-enrolment', { tenantId });
    const value = values[TTL_KEY];
    return inRange(value, min, meta.max ?? Number.MAX_SAFE_INTEGER) ? value : fallback;
  } catch {
    return min;
  }
}

/**
 * The instant (ms) before which issued links are refused. A stored value that is not a
 * non-negative integer gives the default. When the settings cannot be read this throws
 * EnrolmentSettingsUnavailableError: a fence that cannot be read must not be taken as 0, which
 * would let links from before a cut-over through.
 */
export async function resolveEnrolmentMinIssuedAtMs(
  env: EffectiveSettingsEnv,
  tenantId: string
): Promise<number> {
  const meta = CREDENTIAL_ENROLMENT_SETTINGS_META[FENCE_KEY];
  let values: Record<string, unknown>;
  try {
    values = await resolveEffectiveSettings(env, 'credential-enrolment', { tenantId });
  } catch (error) {
    throw new EnrolmentSettingsUnavailableError({ cause: error });
  }
  const value = values[FENCE_KEY];
  return inRange(value, meta.min ?? 0, meta.max ?? Number.MAX_SAFE_INTEGER)
    ? value
    : CREDENTIAL_ENROLMENT_DEFAULTS[FENCE_KEY];
}
