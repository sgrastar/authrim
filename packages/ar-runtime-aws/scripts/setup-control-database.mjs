import { AwsSetupError } from './setup-aws-cli.mjs';

const invalid = () => {
  throw new AwsSetupError('aws_setup_control_database_invalid');
};
/** setup-execution-plan.mjs NEW_ENVIRONMENT_MODE (kept equal by a test; no import cycle). */
export const CONTROL_DATABASE_MODE = 'new-environment';
/** The rights of the Control runtime role: SELECT on the release rollout fence's tables only. */
const PROFILES = ['read_only'];

/**
 * Absent keeps the Control database family off. Present (`{}` or `{ profile: 'read_only' }`, the
 * shape of `adminDatabase`) provisions it; `read_only` is the only profile. A new environment
 * only: a restored deployment refuses it, as the maintenance job does.
 */
export function normalizeSetupControlDatabase(config) {
  const value = config.controlDatabase;
  if (value === undefined) return undefined;
  if (
    !value ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).some((key) => key !== 'profile')
  )
    invalid();
  const profile = Object.hasOwn(value, 'profile') ? value.profile : 'read_only';
  if (!PROFILES.includes(profile)) invalid();
  if (config.mode !== CONTROL_DATABASE_MODE)
    throw new AwsSetupError('aws_setup_control_database_requires_new_environment');
  return { profile };
}

/** Database bootstrap stack parameters; none when the family is off, so the stack stays as before. */
export function controlDatabaseStackParameters(config) {
  return normalizeSetupControlDatabase(config) === undefined ? {} : { ControlDatabase: 'enabled' };
}

/** The maintenance function's resulting environment, as the template sets it. */
export function controlDatabaseEnvironment(config) {
  return normalizeSetupControlDatabase(config) === undefined
    ? {}
    : { AUTHRIM_AWS_CONTROL_DATABASE: 'enabled' };
}
