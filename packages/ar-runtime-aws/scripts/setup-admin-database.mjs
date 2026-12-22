import { AwsSetupError } from './setup-aws-cli.mjs';

const invalid = () => {
  throw new AwsSetupError('aws_setup_admin_database_invalid');
};
const PROFILES = [
  'read_only',
  'read_write',
  'setup',
  'settings',
  'administration',
  'directory',
  'clients',
  'users',
  'tenants',
];

/** Absent keeps the Admin database family off; present selects the Admin runtime role's rights (default read_only). */
export function normalizeSetupAdminDatabase(value) {
  if (value === undefined) return undefined;
  if (
    !value ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).some((key) => key !== 'profile')
  )
    invalid();
  const profile = Object.hasOwn(value, 'profile') ? value.profile : 'read_only';
  if (!PROFILES.includes(profile)) invalid();
  return { profile };
}

/** Database bootstrap stack parameters; none when the family is off, so the stack stays as before. */
export function adminDatabaseStackParameters(config) {
  const selected = normalizeSetupAdminDatabase(config.adminDatabase);
  return selected === undefined
    ? {}
    : { AdminDatabase: 'enabled', AdminDatabaseProfile: selected.profile };
}

/** The maintenance function's resulting environment, as the template sets it (the profile only when not read_only). */
export function adminDatabaseEnvironment(config) {
  const selected = normalizeSetupAdminDatabase(config.adminDatabase);
  return selected === undefined
    ? {}
    : {
        AUTHRIM_AWS_ADMIN_DATABASE: 'enabled',
        ...(selected.profile !== 'read_only'
          ? { AUTHRIM_AWS_ADMIN_DATABASE_PROFILE: selected.profile }
          : {}),
      };
}
