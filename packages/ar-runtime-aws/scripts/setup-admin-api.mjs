import { AwsSetupError } from './setup-aws-cli.mjs';
import { normalizeSetupUi } from './setup-ui-config.mjs';
import { normalizeSetupAdminDatabase } from './setup-admin-database.mjs';
import { normalizeSetupControlDatabase } from './setup-control-database.mjs';
import { normalizeSetupAdminAudit } from './setup-admin-audit.mjs';

/** The mode with no restored backup (setup-execution-plan.mjs NEW_ENVIRONMENT_MODE). */
const NEW_ENVIRONMENT = 'new-environment';
/**
 * The refusal of the `users` write set anywhere but in a new environment set up with it in mind:
 * a restored environment, and (by the executor and the database job) a new environment whose
 * bootstrap stage or runtime secret predates it.
 */
export const SETUP_USERS_REQUIRES_NEW_ENVIRONMENT = 'aws_setup_users_requires_new_environment';

const refuse = (code) => {
  throw new AwsSetupError(`aws_setup_admin_api_${code}`);
};
const ENROLMENT_STATES = ['open', 'closed'];
/** The only write set the Admin API can be given: the Settings API (environment banner save). */
/** Each write set's route profile; the Admin database's grant profile has the set's own name. */
const WRITE_SETS = {
  settings: 'm1_settings',
  administration: 'm2_admin',
  directory: 'm3_directory',
  clients: 'm4_clients',
  users: 'm5_users',
  tenants: 'm6_tenants',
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
 * Absent keeps the Admin API off. Otherwise `{ enabled: true }`, optionally with
 * `setupEnrolment: 'open' | 'closed'` (absent is closed). It needs the external admin console (its
 * baseUrl is the origin) and the Admin database family. Returns the manifest's `adminApi`, before
 * the issuer host is known.
 *
 * Enrolment open serves the first administrator's setup routes (route profile `m0_setup`) and
 * needs the Admin database's `setup` grant; closed serves `m0`. The two always go together: an
 * open enrolment without the `setup` grant could not enrol anyone, and the `setup` grant without
 * the open routes would leave the runtime role able to insert credentials for nothing.
 *
 * `writes` (absent keeps the API read-only) deploys Admin API writes in mode `read_write`:
 * `settings` the Settings API's save (route profile `m1_settings`), `administration` that plus
 * managing the administrators themselves (`m2_admin`), `directory` that plus the tenant update,
 * client update and client secret rotation in the Core database (`m3_directory`), `clients` that
 * plus the client create and delete with their discovery aliases in the Lookup database
 * (`m4_clients`; an environment whose bootstrap secret predates the Lookup database cannot take
 * it), `users` that plus the user create and delete with their PII, Lookup routes and scheduled
 * admin task (`m5_users`; a new environment only, SETUP_USERS_REQUIRES_NEW_ENVIRONMENT otherwise).
 * It goes with the Admin database's grant
 * profile of the same name (both directions), needs the Control database and the admin audit store (the
 * save's audit is co-committed in the Admin database), and excludes an open enrolment: the setup
 * grant is withdrawn before any write is possible. An admin audit store without `writes` is
 * allowed; it only provisions the store.
 */
export function normalizeSetupAdminApi(config) {
  const value = config.adminApi;
  if (value === undefined) return undefined;
  if (
    !value ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).some((key) => !['enabled', 'setupEnrolment', 'writes'].includes(key)) ||
    value.enabled !== true ||
    (Object.hasOwn(value, 'setupEnrolment') && !ENROLMENT_STATES.includes(value.setupEnrolment)) ||
    (Object.hasOwn(value, 'writes') && !Object.hasOwn(WRITE_SETS, value.writes))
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
  const writes = value.writes !== undefined;
  if (writes) {
    if ((value.writes === 'users' || value.writes === 'tenants') && config.mode !== NEW_ENVIRONMENT)
      throw new AwsSetupError(SETUP_USERS_REQUIRES_NEW_ENVIRONMENT);
    if (database.profile !== value.writes) refuse(`writes_requires_${value.writes}_profile`);
    if (open) refuse('writes_require_closed_enrolment');
    if (normalizeSetupControlDatabase(config) === undefined)
      refuse('writes_requires_control_database');
    if (normalizeSetupAdminAudit(config) === undefined) refuse('writes_requires_admin_audit');
  } else if (Object.hasOwn(WRITE_SETS, database.profile))
    refuse(`${database.profile}_profile_requires_writes`);
  if (open !== (database.profile === 'setup'))
    refuse(open ? 'enrolment_requires_setup_profile' : 'setup_profile_requires_enrolment');
  return {
    profile: writes ? WRITE_SETS[value.writes] : open ? 'm0_setup' : 'm0',
    mode: writes ? 'read_write' : 'read_only',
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
