import { AwsSetupError } from './setup-aws-cli.mjs';

const invalid = () => {
  throw new AwsSetupError('aws_setup_admin_audit_invalid');
};
/** setup-execution-plan.mjs NEW_ENVIRONMENT_MODE (kept equal by a test; no import cycle). */
export const ADMIN_AUDIT_MODE = 'new-environment';

/**
 * Absent keeps the admin audit log store off. Present (`{}` only, no keys at all) provisions it:
 * the maintenance job generates the store's keys, storage generation and activation time once, on
 * the first initialise, into the pinned runtime secret. The encrypted admin audit records live in
 * the Admin database (a hot-only log store, no archive). A new environment with the Admin database
 * only.
 */
export function normalizeSetupAdminAudit(config) {
  const value = config.adminAudit;
  if (value === undefined) return undefined;
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).length > 0)
    invalid();
  if (config.mode !== ADMIN_AUDIT_MODE)
    throw new AwsSetupError('aws_setup_admin_audit_requires_new_environment');
  if (config.adminDatabase === undefined)
    throw new AwsSetupError('aws_setup_admin_audit_requires_admin_database');
  return {};
}

/** Database bootstrap stack parameters; none when the store is off, so the stack stays as before. */
export function adminAuditStackParameters(config) {
  return normalizeSetupAdminAudit(config) === undefined ? {} : { AdminAuditStore: 'enabled' };
}

/** The maintenance function's resulting environment, as the template sets it. */
export function adminAuditEnvironment(config) {
  return normalizeSetupAdminAudit(config) === undefined
    ? {}
    : { AUTHRIM_AWS_ADMIN_AUDIT_STORE: 'enabled' };
}
