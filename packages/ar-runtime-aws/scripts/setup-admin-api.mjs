import { AwsSetupError } from './setup-aws-cli.mjs';
import { normalizeSetupUi } from './setup-ui-config.mjs';
import { normalizeSetupAdminDatabase } from './setup-admin-database.mjs';

const refuse = (code) => {
  throw new AwsSetupError(`aws_setup_admin_api_${code}`);
};
const ENROLMENT_STATES = ['open', 'closed'];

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
 * Absent keeps the Admin API off. Otherwise `{ enabled: true }`, optionally with
 * `setupEnrolment: 'open' | 'closed'` (absent is closed). It needs the external admin console (its
 * baseUrl is the origin) and the Admin database family. Returns the manifest's `adminApi`, before
 * the issuer host is known.
 *
 * Enrolment open serves the first administrator's setup routes (route profile `m0_setup`) and
 * needs the Admin database's `setup` grant; closed serves `m0`. The two always go together: an
 * open enrolment without the `setup` grant could not enrol anyone, and the `setup` grant without
 * the open routes would leave the runtime role able to insert credentials for nothing.
 */
export function normalizeSetupAdminApi(config) {
  const value = config.adminApi;
  if (value === undefined) return undefined;
  if (
    !value ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).some((key) => !['enabled', 'setupEnrolment'].includes(key)) ||
    value.enabled !== true ||
    (Object.hasOwn(value, 'setupEnrolment') && !ENROLMENT_STATES.includes(value.setupEnrolment))
  )
    refuse('invalid');
  const selected = normalizeSetupUi(config.components, config.ui, config.mode);
  if (selected?.ui.admin.mode !== 'external') refuse('requires_external_admin_ui');
  // The admin host is served by an API Gateway custom domain (behind CloudFront), on port 443
  // only. The UI rule already makes it an HTTPS origin with no path, query or userinfo; a port
  // here would be stripped from the domain but kept in the manifest, and the runtime's provenance
  // check would then refuse every request.
  if (new URL(selected.ui.admin.baseUrl).port !== '') refuse('origin_port_unsupported');
  const database = normalizeSetupAdminDatabase(config.adminDatabase);
  if (database === undefined) refuse('requires_admin_database');
  const open = value.setupEnrolment === 'open';
  if (open !== (database.profile === 'setup'))
    refuse(open ? 'enrolment_requires_setup_profile' : 'setup_profile_requires_enrolment');
  return {
    profile: open ? 'm0_setup' : 'm0',
    mode: 'read_only',
    origin: selected.ui.admin.baseUrl,
  };
}

/** The manifest's `adminApi` once the issuer is known; refuses a console on the issuer's host. */
export function executionAdminApi(config, issuerOrigin) {
  const adminApi = normalizeSetupAdminApi(config);
  if (adminApi !== undefined && sharesSetupAdminHost(adminApi.origin, issuerOrigin))
    refuse('origin_conflict');
  return adminApi;
}
