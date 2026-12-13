import { AwsSetupError } from './setup-aws-cli.mjs';
import { normalizeSetupUi } from './setup-ui-config.mjs';
import { normalizeSetupAdminDatabase } from './setup-admin-database.mjs';

const refuse = (code) => {
  throw new AwsSetupError(`aws_setup_admin_api_${code}`);
};

/**
 * The runtime's same-host rule (`sharesAwsAdminHost` in src/admin/admin-api-config.ts), kept equal
 * by a parity test: compared by hostname, and an issuer that is not a URL counts as shared.
 */
export function sharesSetupAdminHost(adminOrigin, issuerUrl) {
  try {
    return new URL(adminOrigin).hostname === new URL(issuerUrl).hostname;
  } catch {
    return true;
  }
}

/**
 * Absent keeps the Admin API off. The only other accepted value is `{ enabled: true }`, which needs
 * the external admin console (its baseUrl is the origin) and the Admin database family. Returns the
 * manifest's `adminApi`, before the issuer host is known.
 */
export function normalizeSetupAdminApi(config) {
  const value = config.adminApi;
  if (value === undefined) return undefined;
  if (
    !value ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).join(',') !== 'enabled' ||
    value.enabled !== true
  )
    refuse('invalid');
  const selected = normalizeSetupUi(config.components, config.ui, config.mode);
  if (selected?.ui.admin.mode !== 'external') refuse('requires_external_admin_ui');
  if (normalizeSetupAdminDatabase(config.adminDatabase) === undefined)
    refuse('requires_admin_database');
  return { profile: 'm0', mode: 'read_only', origin: selected.ui.admin.baseUrl };
}

/** The manifest's `adminApi` once the issuer is known; refuses a console on the issuer's host. */
export function executionAdminApi(config, issuerOrigin) {
  const adminApi = normalizeSetupAdminApi(config);
  if (adminApi !== undefined && sharesSetupAdminHost(adminApi.origin, issuerOrigin))
    refuse('origin_conflict');
  return adminApi;
}
