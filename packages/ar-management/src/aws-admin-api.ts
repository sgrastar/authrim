import type { Env } from '@authrim/ar-lib-core';
import worker from './index';
import {
  ADMIN_USER_CREATE_RESERVED_FIELDS,
  ADMIN_USER_UPDATE_RESERVED_FIELDS,
} from './admin-shared';
import { PROFILE_ALIASES } from './admin-user-profile';
import { createInProcessAccountDirectory } from './account-directory-service';
import { AWS_ADMIN_USER_UPDATE_RESTRICTIONS_ENABLED } from './aws-admin-user-update-restrictions';

/**
 * Which Admin API routes the AWS ingress may expose, as named profiles.
 *
 * The existing Hono app still owns authentication, CSRF, tenant resolution, permissions and the
 * `ADMIN_API_MODE=read_only` gate. A profile only narrows which of its routes reach it: it is an
 * outer allowlist, not a second authorisation layer. A later, wider profile (AWS as the primary,
 * writable side) is added as another entry of `AWS_ADMIN_API_PROFILES`; callers keep calling the
 * same two functions.
 *
 * Allowed requests go to the worker's own `fetch` (the default export of `./index`), so they take
 * the same path as on Cloudflare, wrappers included.
 *
 * Matching is on the URL pathname exactly as received: no decoding, no case folding, no
 * trailing-slash or double-slash folding. A variant of an allowed path is therefore not allowed,
 * even where the app might route it the same way.
 */
export interface AwsAdminApiProfile {
  /** `METHOD /path` entries without path parameters. */
  readonly exact: ReadonlySet<string>;
  /** One anchored pattern per route shape with path parameters. */
  readonly patterns: ReadonlyArray<{ readonly method: string; readonly path: RegExp }>;
}

/**
 * A path parameter: unreserved URL characters only. A percent-encoded parameter (which the app
 * would decode before routing) is refused rather than reasoned about.
 */
const PARAM = '[A-Za-z0-9._~-]+';

/**
 * `reserved` names static segments the app registers where this shape has its parameter
 * (`/api/admin/users/operations/:operationId` beside `/api/admin/users/:id/profile`): the app
 * would route such a path to that other handler, so the shape must not match it.
 */
function shape(
  method: string,
  path: string,
  reserved: readonly string[] = []
): { method: string; path: RegExp } {
  const param = reserved.length > 0 ? `(?!(?:${reserved.join('|')})/)${PARAM}` : PARAM;
  return { method, path: new RegExp(`^${path.replace(/:[a-z]+/gu, param)}$`, 'u') };
}

/** Static segments registered directly under `/api/admin/users/` with further segments below. */
const USERS_STATIC = ['operations'] as const;

/**
 * M0: the read-only admin console's shell, users list and user detail, Settings → General, and
 * the team's administrator list; plus signing out. Passkey sign-in itself
 * (`/api/admin/auth/*`) is served by ar-auth, not by this app.
 */
const M0: AwsAdminApiProfile = {
  exact: new Set([
    // Console shell and overview
    'GET /api/admin/me/session',
    'GET /api/admin/me/api-surface',
    'GET /api/admin/me/onboarding',
    'POST /api/admin/logout',
    'GET /api/admin/tenants',
    'GET /api/admin/notices',
    // Users list and user detail
    'GET /api/admin/users',
    'GET /api/admin/sessions',
    'GET /api/admin/roles',
    // Settings → General (the environment banner section is read at platform scope)
    'GET /api/admin/platform/settings/environment-banner',
    // Team: the administrators list
    'GET /api/admin/admins',
  ]),
  patterns: [
    // User detail
    shape('GET', '/api/admin/users/:id'),
    shape('GET', '/api/admin/users/:id/profile', USERS_STATIC),
    shape('GET', '/api/admin/users/:id/activity-log', USERS_STATIC),
    shape('GET', '/api/admin/users/:id/groups', USERS_STATIC),
    shape('GET', '/api/admin/users/:id/roles', USERS_STATIC),
    shape('GET', '/api/admin/users/:id/effective-permissions', USERS_STATIC),
    shape('GET', '/api/admin/groups/:id'),
    // Settings → General
    shape('GET', '/api/admin/tenants/:id/info'),
  ],
};

/**
 * M1 (settings): M0 plus saving the one platform settings category the M0 console shows, the
 * environment banner. Only that exact path: each further category is added here on purpose once
 * what its save touches has been checked on AWS. Its preflight follows from the GET above.
 *
 * Plus the admin audit list, where that save's record is read back (the deployment composes the
 * admin audit log store with this profile only; without it the list answers an error). Not the
 * entry detail: it writes a sensitive-read audit record after the read, whose failure is
 * tolerated, so it would read without its own record on AWS. Composed with mode `read_write`,
 * this allowlist is the only thing between the console and every other write route.
 */
const M1_SETTINGS: AwsAdminApiProfile = {
  exact: new Set([
    ...M0.exact,
    'PATCH /api/admin/platform/settings/environment-banner',
    'GET /api/admin/admin-audit-log',
  ]),
  patterns: M0.patterns,
};

/** A single path parameter that is not one of the static segments registered beside it. */
function shapeExcept(
  method: string,
  prefix: string,
  statics: readonly string[]
): { method: string; path: RegExp } {
  return {
    method,
    path: new RegExp(`^${prefix}/(?!(?:${statics.join('|')})$)${PARAM}$`, 'u'),
  };
}

const ADMINS = '/api/admin/admins';
const ROLES = '/api/admin/admin-roles';
const GROUPS = '/api/admin/admin-groups';
const IP = '/api/admin/ip-allowlist';
const NOTICES = '/api/admin/notices';
const ME = '/api/admin/me';
const APPROVALS = '/api/admin/approvals';

/**
 * M2 (administrators): M1 plus managing the administrators themselves. Every write below commits
 * with its audit record in one transaction (admin-audited-mutation.ts) or, for the three that
 * write no audit record on any deployment (onboarding marks, dismissing a notice), writes one row
 * of the caller's own state.
 *
 * - Accounts: edit, suspend, activate, unlock, deactivate; direct role assignments.
 * - Custom roles and their assignments; groups, their members and role grants.
 * - The admin IP allowlist.
 * - The caller's own passkeys and WebAuthn second factor, re-authentication, and step-up receipts
 *   (role grants and revocations need one).
 * - Two-person approval (step-up L3): asking for it and withdrawing one's own request, and the
 *   approvals list, detail, decision and cancellation. The decision and cancellation handlers
 *   refuse a request of any other surface here (409 `approval_surface_unavailable`), going by the
 *   `ADMIN_API_SURFACE` this module sets. Filing any other approval request, reminders, artifacts
 *   and grants are not here.
 * - Resolving and dismissing console notices; onboarding marks.
 *
 * Not here, each for a named reason: invitations (creating one sends an e-mail), TOTP (its rate
 * limiter and secret sealing key), Keyring factors and wallet credential revocation (the issuer
 * service and the Core database), second-factor recovery writes and notice channels (e-mail, an
 * encryption key), announcements, machine principals, and every tenant, client and user write.
 */
const M2_ADMIN: AwsAdminApiProfile = {
  exact: new Set([
    ...M1_SETTINGS.exact,
    // Roles and groups
    `GET ${ROLES}`,
    `GET ${ROLES}/permissions/list`,
    `POST ${ROLES}`,
    `GET ${GROUPS}`,
    `POST ${GROUPS}`,
    // IP allowlist
    `GET ${IP}`,
    `POST ${IP}`,
    `POST ${IP}/check`,
    // The caller's own credentials and step-up
    `GET ${ME}/passkeys`,
    `POST ${ME}/passkeys/options`,
    `POST ${ME}/passkeys/complete`,
    `GET ${ME}/second-factors`,
    `GET ${ME}/second-factor-recovery`,
    `POST ${ME}/second-factors/webauthn/options`,
    `POST ${ME}/second-factors/webauthn/verify`,
    `POST ${ME}/reauth/passkey/options`,
    `POST ${ME}/reauth/passkey/verify`,
    `POST ${ME}/reauth/second-factor/options`,
    `POST ${ME}/reauth/second-factor/verify`,
    `GET ${ME}/step-up/requirements`,
    `POST ${ME}/step-up/receipts`,
    `POST ${ME}/step-up/approvals`,
    // Two-person approval
    `GET ${APPROVALS}`,
  ]),
  patterns: [
    ...M1_SETTINGS.patterns,
    // Accounts (`cross-tenant-exceptions` is another read, registered beside `:id`)
    shapeExcept('GET', ADMINS, ['cross-tenant-exceptions']),
    shapeExcept('PATCH', ADMINS, ['cross-tenant-exceptions']),
    shapeExcept('DELETE', ADMINS, ['cross-tenant-exceptions']),
    shape('POST', `${ADMINS}/:id/suspend`),
    shape('POST', `${ADMINS}/:id/activate`),
    shape('POST', `${ADMINS}/:id/unlock`),
    shape('POST', `${ADMINS}/:id/roles`),
    shape('DELETE', `${ADMINS}/:id/role-assignments/:assignment`),
    shape('DELETE', `${ADMINS}/:id/roles/:role`),
    // Roles
    shapeExcept('GET', ROLES, ['permissions']),
    shapeExcept('PATCH', ROLES, ['permissions']),
    shapeExcept('DELETE', ROLES, ['permissions']),
    shape('GET', `${ROLES}/:id/effective-permissions`),
    shape('GET', `${ROLES}/:id/assignments`),
    shape('POST', `${ROLES}/:id/assignments`),
    shape('PATCH', `${ROLES}/:id/assignments/:assignment`),
    shape('DELETE', `${ROLES}/:id/assignments/:assignment`),
    // Groups
    shape('GET', `${GROUPS}/:id`),
    shape('PATCH', `${GROUPS}/:id`),
    shape('DELETE', `${GROUPS}/:id`),
    shape('GET', `${GROUPS}/:id/members`),
    shape('PUT', `${GROUPS}/:id/members/:admin`),
    shape('DELETE', `${GROUPS}/:id/members/:admin`),
    shape('GET', `${GROUPS}/:id/role-grants`),
    shape('POST', `${GROUPS}/:id/role-grants`),
    shape('PATCH', `${GROUPS}/:id/role-grants/:grant`),
    shape('DELETE', `${GROUPS}/:id/role-grants/:grant`),
    // IP allowlist
    shapeExcept('GET', IP, ['check']),
    shapeExcept('PATCH', IP, ['check']),
    shapeExcept('DELETE', IP, ['check']),
    shape('POST', `${IP}/:id/enable`),
    shape('POST', `${IP}/:id/disable`),
    // The caller's own credentials
    shapeExcept('PATCH', `${ME}/passkeys`, ['options', 'complete']),
    shapeExcept('DELETE', `${ME}/passkeys`, ['options', 'complete']),
    shapeExcept('DELETE', `${ME}/second-factors`, ['totp', 'webauthn']),
    shape('GET', `${ME}/step-up/approvals/:request`),
    shape('POST', `${ME}/step-up/approvals/:request/cancel`),
    // Two-person approval (`preview` is registered beside `:request`, for POST only)
    shapeExcept('GET', APPROVALS, ['preview']),
    shape('POST', `${APPROVALS}/:request/steps/:step/approve`),
    shape('POST', `${APPROVALS}/:request/steps/:step/deny`),
    shape('POST', `${APPROVALS}/:request/cancel`),
    // Notices and onboarding
    shape('GET', `${NOTICES}/:id`),
    shape('POST', `${NOTICES}/:id/dismiss`),
    shape('POST', `${NOTICES}/:id/resolve`),
    shape('PUT', `${ME}/onboarding/:item`),
    shape('DELETE', `${ME}/onboarding/:item`),
  ],
};

/**
 * M3 (directory): M2 plus three writes of the tenant and client directory in the Core database,
 * each recorded as an intent in the Admin database before the Core change, a marker committed with
 * the Core change and an outcome after it (admin-directory-audited-mutation.ts):
 *
 * - `PATCH /api/admin/tenants/:id`: a tenant's name, code and description.
 * - `PUT /api/admin/clients/:id`: a client's settings.
 * - `POST /api/admin/clients/:id/regenerate-secret`: a client secret rotation.
 *
 * Not here: creating or deleting a tenant or a client, every user write, admin invitations, and
 * every other tenant or client route (each reads or writes more than these three have been checked
 * for on AWS). `bulk` is registered beside `/api/admin/clients/:id` (only for DELETE, but kept out
 * of the PUT shape so that no static segment can ever be taken for a client id).
 */
const M3_DIRECTORY: AwsAdminApiProfile = {
  exact: M2_ADMIN.exact,
  patterns: [
    ...M2_ADMIN.patterns,
    shape('PATCH', '/api/admin/tenants/:id'),
    shapeExcept('PUT', '/api/admin/clients', ['bulk']),
    shape('POST', '/api/admin/clients/:id/regenerate-secret'),
  ],
};

/**
 * M4 (clients): M3 plus creating and deleting a client, each recorded the same way (intent,
 * marker committed with the Core change, outcome), with the client's discovery alias written
 * through the deployment's tenant alias directory before (pending, or disabled on delete) and after
 * (active) the Core change:
 *
 * - `POST /api/admin/clients`: a client create.
 * - `DELETE /api/admin/clients/:id`: a client delete (never `bulk`, registered beside it).
 * - `GET /api/admin/clients` and `GET /api/admin/clients/:id`: the client list and detail, so a
 *   created client can be seen. Both read the Core database only (the client rows, and the
 *   detail's web origin rows; no client cache is composed on AWS).
 *
 * Not here: bulk delete, the client's usage, service flow and every other route M3 leaves out.
 */
const M4_CLIENTS: AwsAdminApiProfile = {
  exact: new Set([...M3_DIRECTORY.exact, 'POST /api/admin/clients', 'GET /api/admin/clients']),
  patterns: [
    ...M3_DIRECTORY.patterns,
    shapeExcept('DELETE', '/api/admin/clients', ['bulk']),
    shapeExcept('GET', '/api/admin/clients', ['bulk']),
  ],
};

/**
 * M5 (users): M4 plus creating, updating, suspending, locking, activating and deleting an end
 * user, through the shared handlers (the durable creation operation, the phased profile update,
 * the audited lifecycle transitions and the shared deletion runner), and reading a creation that
 * answered 202:
 *
 * - `POST /api/admin/users`: create, with an `Idempotency-Key` (201, or 202 while the account's
 *   directory publication is still pending).
 * - `PUT /api/admin/users/:id`: update the built-in profile fields and verification flags.
 * - `POST /api/admin/users/:id/suspend`, `/lock`, `/activate`: lifecycle transitions.
 * - `DELETE /api/admin/users/:id`: delete (200 when it completed, 202 when accepted).
 * - `GET /api/admin/users/operations/:operationId`: a pending creation's state.
 * - `POST /api/admin/users/:id/passkey-enrolment-links`, `GET` and `DELETE` on `.../current`: a
 *   passkey enrolment link for an existing user. The issuing answer carries the link, so it is
 *   forwarded as it is, never through a wrapper that stores or logs a response body.
 * - `DELETE /api/admin/users/:id/sessions`: end every session of a user. The apps the user signed
 *   in to are not notified: this deployment delivers no logout notification.
 * - `DELETE /api/admin/users/:id/refresh-tokens`: revoke a user's refresh tokens, of one client
 *   with `?clientId=`.
 * - `GET /api/admin/users/:id/consents`, `DELETE .../:client`: a user's consents to clients;
 *   withdrawing one also revokes the refresh tokens issued under it.
 * - `GET /api/admin/users/:id/consent-records`, `GET .../:statement/history` and
 *   `POST .../:statement/withdraw`: a user's agreements to consent statements.
 * - `POST /api/admin/users/:id/roles` and `DELETE .../:assignment`: give a user a role, and take one
 *   away. The tokens issued afterwards carry the change (no role cache is composed on AWS).
 * - `GET`, `POST /api/admin/groups`, `PUT` and `DELETE /api/admin/groups/:id`: the end-user groups.
 *   A service group's state, parent and existence follow its rules, which are not saved here.
 * - `GET`, `POST /api/admin/groups/:id/members` and `DELETE .../:subject`; `GET`,
 *   `POST /api/admin/groups/:id/roles` and `DELETE .../:role`: a group's members with their
 *   contacts, and the roles it gives. The tokens issued afterwards carry the change.
 * - `POST /api/admin/roles`, `GET`, `PATCH` and `DELETE /api/admin/roles/:id`, `GET .../assignments`
 *   and `.../group-assignments`: an end-user role, the users who hold it with their contacts, and
 *   the groups it is given to.
 * - `GET`, `POST /api/admin/role-assignment-rules`, `GET`, `PUT` and `DELETE .../:id`: the rules that
 *   give a role at a first external sign-in, which reads them each time (no rule cache is composed
 *   on AWS). Each write is recorded in the admin audit log. Trying a rule out needs the tenant's
 *   key, which this profile does not have (M6).
 * - `GET`, `POST /api/admin/tenants/:id/invitations` and `DELETE .../:invitation`: invitations to
 *   sign up to a tenant. The list answers no token; the link is in the creating answer only.
 *
 * Narrower than on Cloudflare, refused before the handler (awsUsersRequestRefusal): no custom
 * claim field (the deployment grants none of their writes), no `user_type` other than `end_user`
 * on a create and none at all on an update (the delete and the list cover end users only). After
 * authentication, an update is also refused for an e-mail change and for a tenant with an active
 * custom claim schema other than the built-in profile rows (aws-admin-user-update-restrictions.ts).
 * A transition's `reason_detail` is not stored (awsLifecycleRequest). Not here: resume, anonymize,
 * PII-only erasure and every other user route; saving the service group rules.
 */
const M5_USERS: AwsAdminApiProfile = {
  exact: new Set([
    ...M4_CLIENTS.exact,
    'POST /api/admin/users',
    'GET /api/admin/admin-invitations',
    'POST /api/admin/admin-invitations',
    'GET /api/admin/groups',
    'POST /api/admin/groups',
    'POST /api/admin/roles',
    'GET /api/admin/role-assignment-rules',
    'POST /api/admin/role-assignment-rules',
  ]),
  patterns: [
    ...M4_CLIENTS.patterns,
    shape('DELETE', '/api/admin/users/:id'),
    shape('GET', '/api/admin/users/operations/:operation'),
    // `operations` is registered beside `:id`: never taken for a user id.
    shapeExcept('PUT', '/api/admin/users', USERS_STATIC),
    shape('POST', '/api/admin/users/:id/suspend', USERS_STATIC),
    shape('POST', '/api/admin/users/:id/lock', USERS_STATIC),
    shape('POST', '/api/admin/users/:id/activate', USERS_STATIC),
    shape('POST', '/api/admin/users/:id/passkey-enrolment-links', USERS_STATIC),
    shape('GET', '/api/admin/users/:id/passkey-enrolment-links/current', USERS_STATIC),
    shape('DELETE', '/api/admin/users/:id/passkey-enrolment-links/current', USERS_STATIC),
    // Ending a user's sign-ins, and the user's consents
    shape('DELETE', '/api/admin/users/:id/sessions', USERS_STATIC),
    shape('DELETE', '/api/admin/users/:id/refresh-tokens', USERS_STATIC),
    shape('GET', '/api/admin/users/:id/consents', USERS_STATIC),
    shape('DELETE', '/api/admin/users/:id/consents/:client', USERS_STATIC),
    shape('GET', '/api/admin/users/:id/consent-records', USERS_STATIC),
    shape('GET', '/api/admin/users/:id/consent-records/:statement/history', USERS_STATIC),
    shape('POST', '/api/admin/users/:id/consent-records/:statement/withdraw', USERS_STATIC),
    // End-user roles and groups, and the roles of a user
    shape('PUT', '/api/admin/groups/:id'),
    shape('DELETE', '/api/admin/groups/:id'),
    shape('GET', '/api/admin/groups/:id/members'),
    shape('POST', '/api/admin/groups/:id/members'),
    shape('DELETE', '/api/admin/groups/:id/members/:subject'),
    shape('GET', '/api/admin/groups/:id/roles'),
    shape('POST', '/api/admin/groups/:id/roles'),
    shape('DELETE', '/api/admin/groups/:id/roles/:role'),
    shape('GET', '/api/admin/roles/:id'),
    shape('PATCH', '/api/admin/roles/:id'),
    shape('DELETE', '/api/admin/roles/:id'),
    shape('GET', '/api/admin/roles/:id/assignments'),
    shape('GET', '/api/admin/roles/:id/group-assignments'),
    shape('GET', '/api/admin/role-assignment-rules/:id'),
    shape('PUT', '/api/admin/role-assignment-rules/:id'),
    shape('DELETE', '/api/admin/role-assignment-rules/:id'),
    shape('POST', '/api/admin/users/:id/roles', USERS_STATIC),
    shape('DELETE', '/api/admin/users/:id/roles/:assignment', USERS_STATIC),
    // Team administrator invitations
    shape('POST', '/api/admin/admin-invitations/:id/resend'),
    shape('DELETE', '/api/admin/admin-invitations/:id'),
    // Invitations of a tenant's end users
    shape('GET', '/api/admin/tenants/:id/invitations'),
    shape('POST', '/api/admin/tenants/:id/invitations'),
    shape('DELETE', '/api/admin/tenants/:id/invitations/:invitation'),
  ],
};

const FLOWS = '/api/admin/flows';
const SCREENS = '/api/admin/screens';
const EXTERNAL_PROVIDERS = '/api/admin/external-providers';
const CONSENT_STATEMENTS = '/api/admin/consent-statements';
const IDENTITY_MAPPING = '/api/admin/identity-mapping';

/** Static segments registered directly under `/api/admin/flows/`. */
const FLOWS_STATIC = ['node-types', 'import'] as const;

/**
 * A flow id: the parameter characters and the colon its built-in forms carry
 * (`flow-passkey-login:<tenant>`, `rp-service:<tenant>:<client>`), as itself or as the `%3A` a
 * client's `encodeURIComponent` sends. A colon is not a path delimiter, so both spellings name the
 * same single segment the app routes; every other encoded character stays refused.
 */
const FLOW_ID = `${PARAM}(?:(?::|%3A)${PARAM})*`;

/** `/api/admin/flows/:id` with an optional static suffix, never one of the static segments. */
function flowShape(method: string, suffix = ''): { method: string; path: RegExp } {
  const statics = `(?!(?:${FLOWS_STATIC.join('|')})${suffix === '' ? '$' : '/'})`;
  return { method, path: new RegExp(`^${FLOWS}/${statics}${FLOW_ID}${suffix}$`, 'u') };
}
/** The tenant settings categories that may be saved, each by name. */
const TENANT_SETTINGS_SAVES = [
  'session',
  'oauth',
  'security',
  'tokens',
  'federation',
  'assurance',
  'rate-limit',
  'institution',
  'feature-flags',
  'check',
  'groups',
  'login-ui',
  'authentication-methods',
  'self-service',
  'login-entry',
  'tenant-discovery-ui',
  'account-lifecycle',
  'credential-enrolment',
] as const;
/** The client settings categories that may be saved, each by name. */
const CLIENT_SETTINGS_SAVES = ['oauth', 'security', 'login-ui'] as const;
/** The platform settings categories that may be saved, besides M1's `environment-banner`. */
const PLATFORM_SETTINGS_SAVES = [
  'security',
  'admin-invitations',
  'machine-access',
  'feature-flags',
  'login-entry',
  'tenant-discovery-ui',
  'authentication-methods',
  'profiles',
  'session',
] as const;
const PROFILE_COLLECTIONS = [
  '/api/admin/authentication-method-profiles',
  '/api/admin/session-profiles',
] as const;
/** Static segments registered directly under `/api/admin/platform/settings/`. */
const PLATFORM_SETTINGS_STATIC = ['legacy-import'] as const;
/** The attribute mapping reads under `/api/admin/identity-mapping/`, besides those with an ID. */
const IDENTITY_MAPPING_READS = [
  'sets',
  'sets/compare',
  'usage',
  'effective',
  'failures',
  'test-users',
  'history',
  'catalogs',
  'protocol-schemas',
  'external-schemas',
  'source-profiles',
  'destination-profiles',
  'attribute-groups',
  'attribute-fields',
  'templates',
  'schema-readiness',
] as const;
/** What tries a mapping out there: a POST that saves nothing. */
const IDENTITY_MAPPING_TRIALS = [
  'explain',
  'preview-effective',
  'preview/csv',
  'preview/saml',
  'preview/oidc',
] as const;
/** Static segments registered directly under `/api/admin/identity-mapping/sets/`. */
const IDENTITY_MAPPING_SETS_STATIC = ['compare'] as const;
/** Static segments registered directly under `/api/admin/consent-statements/`. */
const CONSENT_STATEMENTS_STATIC = ['usage', 'reference-audit'] as const;

/**
 * M6 (tenants): M5 plus multi-tenant creation, detail, provisioning inspection/retry, and
 * service-flow preset choices for a new tenant, and the console's service flow and screen pages:
 *
 * - `POST /api/admin/tenants`: create and provision a tenant (immediately served on
 *   `https://<tenant>.<IssuerHost>` once active).
 * - `GET /api/admin/tenants/:id`: a tenant's detail.
 * - `GET /api/admin/tenants/:id/provisioning` and `POST /api/admin/tenants/:id/provisioning/retry`:
 *   inspect or retry a tenant's provisioning operation.
 * - `GET /api/admin/tenant-flow-presets`: published service-flow choices when copying from an
 *   existing tenant during creation.
 * - Service flows: a tenant's flow assignments (read, set), one flow (create, read, update,
 *   publish, protect) and a client's own service flow (read, save). Each write changes the Core
 *   database and is then recorded in the admin audit log.
 * - Screens: list, create, read, update and delete. The list, and the read of a built-in screen
 *   still in its older form, also create or bring up to date the tenant's built-in screens, as one
 *   recorded write (left to the next read while another write is in its way).
 *   A write of these, or of an app, after which the tenant could no longer sign in answers 400
 *   `aws_admin_change_would_stop_sign_in` with its `reason` (aws-admin-settings-save-guard.ts).
 * - A screen's response records, read from the tenant's PII stores as the runtime's account
 *   directory lists them.
 * - Consent statements: list, usage, create, read, update, and delete or retire; their versions:
 *   list, create, update a draft, publish, delete a draft; a draft version's texts: list, save,
 *   delete. Each write changes the Core database and is then recorded in the admin audit log. A
 *   change of what people are asked reaches the tenant's account stores with the scheduled task
 *   (aws-admin-task-consent-projection.ts).
 * - External identity providers: list, create, read, update, delete, and registering this
 *   deployment as a client at the provider. Each change commits with its audit record. A
 *   deployment with no way out to providers lists none and refuses a change.
 * - `GET /api/admin/signing-keys/status`, `POST .../rotate` and `.../emergency-rotate`: a
 *   tenant's RS256 signing keys, in its sealed key state. Each change commits with a Core audit row
 *   and is recorded in the admin audit log. Revoking a VC issuer key is not here.
 * - `POST /api/admin/role-assignment-rules/evaluate` and `.../:id/test`: what the role assignment
 *   rules give a person. They save nothing, and hash the domain of an address with the tenant's own
 *   key, as its sign-in does.
 * - What those pages choose from, read only: custom claims.
 * - Attribute mappings: the sets (list, one, compared, create, save, delete), where they are used
 *   and what applies, the catalogs, schemas, profiles, groups, fields and templates they are made
 *   of (read only), failures, saved test users (read, replace), the change history, and a
 *   connection's incoming mapping (read, save). Each write commits with its audit record. A set
 *   that is put in use, taken out of use or deleted is refused as a change of a flow is when a
 *   tenant could no longer sign in; a set the platform owns is judged for every tenant. The
 *   previews and explanations are asked for with POST and save nothing. A hash that is tried out is
 *   made with the tenant's own key; an identifier is not made for a test user, on any deployment.
 * - Settings: any category's read at the tenant, client and platform level. Saves (PATCH) by
 *   category name: TENANT_SETTINGS_SAVES, CLIENT_SETTINGS_SAVES, PLATFORM_SETTINGS_SAVES (and M1's
 *   `environment-banner`). A save and its audit record commit together. A save that would change a
 *   human verification setting answers 400 `aws_admin_human_verification_settings_unsupported`
 *   (aws-admin-human-verification-restrictions.ts): its providers live in the plugin subsystem,
 *   which this runtime does not have. A save that would leave a tenant with settings the sign-in
 *   runtime cannot serve answers 400 `aws_admin_settings_would_stop_sign_in` with its `reason`
 *   (aws-admin-settings-save-guard.ts): the tenant's own save, or a platform save for any tenant.
 *   Such a save commits only if, since it was judged, no other judged save or write has and no
 *   tenant's creation moved on to be judged too; else it answers 409.
 * - Authentication method and session profiles: a tenant's own (create, read, update, delete), its
 *   copies of the platform's, and its Default. Each change of a named profile or a copy commits
 *   with its audit record; so does a change of a Default, whose settings documents (two, for the
 *   session Default) are saved together with one record each. The settings refusals above apply to
 *   a Default too, and the one of human verification settings to named method profiles and copies.
 *
 * Not here, each for a named reason: the flow list, delete, copy, validate, compile, versions,
 * export, import and node types, removing an assignment, and a client's usage (no served page
 * calls them); reading one consent statement version by itself and the audit of consent references
 * (neither has been checked on AWS); every write of a custom claim, and of the platform's own
 * profiles (none has been checked on AWS); the settings saves that reach what this runtime does
 * not have or has not been checked with (`plugin`, `dcr`, `ciba`, `device-flow`, `log-storage`,
 * `dr-backup`, `tenant-backup`, `tenant-capabilities`, `cache`, `bulk-apply`, `identity-mapping`,
 * `tenant`, `client`, and with it `PATCH /api/admin/clients/:id/settings`, which saves `client`);
 * restoring an attribute mapping from its history, every write of what a mapping is made of
 * (catalogs, schemas, profiles, groups, fields, templates), source authority contracts, review
 * tasks, operational notifications, entitlements, provisioning assignment rules and lifecycle
 * signals (none has been checked on AWS); the list of scopes, whose read makes the standard scopes
 * a tenant does not have yet and leaves no audit record of it (no served page reads it);
 * looking a provider's endpoints up before it is saved (`external-providers/discover-oidc`: it may
 * reach any host, and only a saved provider's own are allowed out);
 * settings history, comparison, rollback, bulk apply and the import of the older stores with its
 * preview (none has been checked on AWS); the settings metadata (the console does not read it). A
 * flow id may carry colons (FLOW_ID); every other parameter refuses any encoded character.
 */
const M6_TENANTS: AwsAdminApiProfile = {
  exact: new Set([
    ...M5_USERS.exact,
    'POST /api/admin/tenants',
    'GET /api/admin/tenant-flow-presets',
    // Service flows
    'GET /api/admin/flow-assignments',
    'PUT /api/admin/flow-assignments',
    `POST ${FLOWS}`,
    // Screens
    `GET ${SCREENS}`,
    `POST ${SCREENS}`,
    // Consent statements
    `GET ${CONSENT_STATEMENTS}`,
    `POST ${CONSENT_STATEMENTS}`,
    `GET ${CONSENT_STATEMENTS}/usage`,
    // External identity providers
    `GET ${EXTERNAL_PROVIDERS}`,
    `POST ${EXTERNAL_PROVIDERS}`,
    // Trying the role assignment rules out
    'POST /api/admin/role-assignment-rules/evaluate',
    // Signing keys
    'GET /api/admin/signing-keys/status',
    'POST /api/admin/signing-keys/rotate',
    'POST /api/admin/signing-keys/emergency-rotate',
    // What the pages choose from
    'GET /api/admin/custom-claims',
    // Settings
    ...PLATFORM_SETTINGS_SAVES.map((category) => `PATCH /api/admin/platform/settings/${category}`),
    // Profiles
    'GET /api/admin/authentication-method-profiles',
    'POST /api/admin/authentication-method-profiles',
    'GET /api/admin/session-profiles',
    'POST /api/admin/session-profiles',
    // Attribute mappings
    `POST ${IDENTITY_MAPPING}/sets`,
    `PUT ${IDENTITY_MAPPING}/test-users`,
    ...IDENTITY_MAPPING_READS.map((name) => `GET ${IDENTITY_MAPPING}/${name}`),
    ...IDENTITY_MAPPING_TRIALS.map((name) => `POST ${IDENTITY_MAPPING}/${name}`),
  ]),
  patterns: [
    ...M5_USERS.patterns,
    shape('GET', '/api/admin/tenants/:id'),
    shape('GET', '/api/admin/tenants/:id/provisioning'),
    shape('POST', '/api/admin/tenants/:id/provisioning/retry'),
    // Service flows (`node-types` and `import` are registered beside `:id`)
    flowShape('GET'),
    flowShape('PATCH'),
    flowShape('POST', '/publish'),
    flowShape('PATCH', '/protection'),
    shape('GET', '/api/admin/clients/:id/service-flow', ['bulk']),
    shape('PUT', '/api/admin/clients/:id/service-flow', ['bulk']),
    // Screens
    shape('GET', `${SCREENS}/:id`),
    shape('PUT', `${SCREENS}/:id`),
    shape('DELETE', `${SCREENS}/:id`),
    shape('GET', `${SCREENS}/:id/responses`),
    // Consent statements (`usage` and `reference-audit` are registered beside `:id`)
    ...['GET', 'PUT', 'DELETE'].map((method) =>
      shapeExcept(method, CONSENT_STATEMENTS, CONSENT_STATEMENTS_STATIC)
    ),
    ...[
      ['GET', '/versions'],
      ['POST', '/versions'],
      ['PUT', '/versions/:version'],
      ['DELETE', '/versions/:version'],
      ['POST', '/versions/:version/activate'],
      ['GET', '/versions/:version/localizations'],
      ['PUT', '/versions/:version/localizations/:lang'],
      ['DELETE', '/versions/:version/localizations/:lang'],
    ].map(([method, path]) =>
      shape(method, `${CONSENT_STATEMENTS}/:id${path}`, CONSENT_STATEMENTS_STATIC)
    ),
    // External identity providers (`discover-oidc` is registered beside `:id`)
    ...['GET', 'PUT', 'DELETE'].map((method) =>
      shapeExcept(method, EXTERNAL_PROVIDERS, ['discover-oidc'])
    ),
    shape('POST', `${EXTERNAL_PROVIDERS}/:id/register`, ['discover-oidc']),
    // Trying a role assignment rule out (`evaluate` is registered beside `:id`)
    shape('POST', '/api/admin/role-assignment-rules/:id/test', ['evaluate']),
    // Settings
    shape('GET', '/api/admin/tenants/:id/settings/:category'),
    ...TENANT_SETTINGS_SAVES.map((category) =>
      shape('PATCH', `/api/admin/tenants/:id/settings/${category}`)
    ),
    shape('GET', '/api/admin/clients/:id/settings', ['bulk']),
    shape('GET', '/api/admin/clients/:id/settings/:category', ['bulk']),
    ...CLIENT_SETTINGS_SAVES.map((category) =>
      shape('PATCH', `/api/admin/clients/:id/settings/${category}`, ['bulk'])
    ),
    shapeExcept('GET', '/api/admin/platform/settings', PLATFORM_SETTINGS_STATIC),
    // Profiles
    ...PROFILE_COLLECTIONS.flatMap((collection) =>
      ['GET', 'PUT', 'DELETE'].map((method) => shape(method, `${collection}/:id`))
    ),
    // Attribute mappings (`compare` is registered beside `:id`)
    ...['GET', 'PUT', 'DELETE'].map((method) =>
      shapeExcept(method, `${IDENTITY_MAPPING}/sets`, IDENTITY_MAPPING_SETS_STATIC)
    ),
    shape('POST', `${IDENTITY_MAPPING}/sets/:id/preview-change`, IDENTITY_MAPPING_SETS_STATIC),
    ...['op', 'idp'].flatMap((kind) => [
      shape('GET', `${IDENTITY_MAPPING}/inbound/${kind}/:id`),
      shape('PUT', `${IDENTITY_MAPPING}/inbound/${kind}/:id`),
      shape('POST', `${IDENTITY_MAPPING}/inbound/${kind}/:id/preview`),
    ]),
  ],
};

export const AWS_ADMIN_API_PROFILES = {
  m0: M0,
  m1_settings: M1_SETTINGS,
  m2_admin: M2_ADMIN,
  m3_directory: M3_DIRECTORY,
  m4_clients: M4_CLIENTS,
  m5_users: M5_USERS,
  m6_tenants: M6_TENANTS,
} as const satisfies Record<string, AwsAdminApiProfile>;

export type AwsAdminApiProfileName = keyof typeof AWS_ADMIN_API_PROFILES;

export const DEFAULT_AWS_ADMIN_API_PROFILE: AwsAdminApiProfileName = 'm0';

function allows(profile: AwsAdminApiProfile, method: string, pathname: string): boolean {
  if (profile.exact.has(`${method} ${pathname}`)) return true;
  return profile.patterns.some((route) => route.method === method && route.path.test(pathname));
}

type AdminApiSurface = NonNullable<Env['ADMIN_API_SURFACE']>;

const surfaces = new Map<AwsAdminApiProfileName, AdminApiSurface>();

/** A profile's list as the app reports it (`GET /api/admin/me/api-surface`). */
function adminApiSurfaceOf(profileName: AwsAdminApiProfileName): AdminApiSurface {
  let surface = surfaces.get(profileName);
  if (!surface) {
    const profile: AwsAdminApiProfile = AWS_ADMIN_API_PROFILES[profileName];
    surface = {
      exact: [...profile.exact],
      patterns: profile.patterns.map((route) => ({
        methods: [route.method],
        path: route.path.source,
      })),
    };
    surfaces.set(profileName, surface);
  }
  return surface;
}

const surfaceEnvs = new WeakMap<Env, Map<AwsAdminApiProfileName, Env>>();

/**
 * `env` with the profile's list, the shared Env left as it is. One copy per Env and profile, not
 * per request: the app keeps caches keyed on the Env object it is given (settings, tenant
 * existence, logging policy), and a new object each time would empty them on every request.
 */
function envWithSurface(env: Env, profileName: AwsAdminApiProfileName): Env {
  let byProfile = surfaceEnvs.get(env);
  if (!byProfile) {
    byProfile = new Map();
    surfaceEnvs.set(env, byProfile);
  }
  let copy = byProfile.get(profileName);
  if (!copy) {
    copy = { ...env, ADMIN_API_SURFACE: adminApiSurfaceOf(profileName) };
    byProfile.set(profileName, copy);
  }
  return copy;
}

/**
 * Whether the AWS ingress exposes this request. OPTIONS (a browser preflight) is exposed only
 * for a path the profile exposes with some method.
 */
export function isAwsAdminApiRoute(
  method: string,
  pathname: string,
  profileName: AwsAdminApiProfileName = DEFAULT_AWS_ADMIN_API_PROFILE
): boolean {
  const profile = AWS_ADMIN_API_PROFILES[profileName];
  const verb = method.toUpperCase();
  if (verb === 'OPTIONS') {
    return (
      [...profile.exact].some((entry) => entry.slice(entry.indexOf(' ') + 1) === pathname) ||
      profile.patterns.some((route) => route.path.test(pathname))
    );
  }
  return allows(profile, verb, pathname);
}

/** The profiles that create and delete end users (and need the in-process account directory). */
const USER_WRITE_PROFILES: ReadonlySet<AwsAdminApiProfileName> = new Set([
  'm5_users',
  'm6_tenants',
]);

/** How long a request may wait for the in-process account directory (publish or remove). */
export const AWS_ADMIN_ACCOUNT_DIRECTORY_BUDGET_MS = 20_000;

/**
 * How long work a request starts in the background may run before it hands over. The serving
 * function is cut at 30 s and answers only after that work has settled, so this leaves 20 s for
 * the sub-step in progress, its saved position and the response. The bound is looked at between
 * sub-steps only: one that outlasts the rest is cut with the function, the request fails, and the
 * operation (durable, under a lease) is resumed by the scheduled task.
 */
export const AWS_ADMIN_REQUEST_BACKGROUND_BUDGET_MS = 10_000;

export interface AwsAdminApiRequestOptions {
  /**
   * A profile that writes users (`m5_users`): the Env the in-process account directory publishes
   * and removes with, over its own Core connection (so a publication the request stopped waiting
   * for cannot hold the connection the handler goes on with). Required there; ignored otherwise.
   */
  accountDirectoryEnv?: Env;
  /**
   * When the request arrived (epoch milliseconds), for the directory's deadline; the time of this
   * call otherwise.
   */
  startedAtMs?: number;
  /** Test seam: the clock of the directory's deadline; `Date.now` otherwise. */
  nowMs?: () => number;
}

function invalidRequest(description: string): Response {
  return Response.json(
    { error: 'invalid_request', error_description: description },
    { status: 400 }
  );
}

/**
 * The user create's AWS-only refusals, decided on the body before the handler runs: any key the
 * create does not reserve is a custom claim field, refused by its presence (an empty string or
 * null still names a field, which the handler would write or delete); `user_type` other than
 * `end_user` is refused. A body that is not a JSON object is left to the handler, which refuses it
 * before any write as it does on Cloudflare.
 */
async function awsUsersRequestRefusal(request: Request): Promise<Response | null> {
  let body: unknown;
  try {
    body = JSON.parse(await request.clone().text());
  } catch {
    return null;
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.some((key) => !ADMIN_USER_CREATE_RESERVED_FIELDS.has(key)))
    return invalidRequest('aws_admin_user_custom_fields_unsupported');
  if (
    Object.hasOwn(body, 'user_type') &&
    (body as { user_type?: unknown }).user_type !== 'end_user'
  )
    return invalidRequest('aws_admin_user_type_unsupported');
  return null;
}

/**
 * The keys an update may carry on AWS: the built-in fields the update writes without a custom
 * claim schema (ADMIN_USER_UPDATE_RESERVED_FIELDS, `user_type` refused below), their aliases
 * (`display_name`, `picture_url`), and `registration_state`, which the handler refuses with its
 * own message before any write. Any other key (a custom claim field, or a standard claim such as
 * `middle_name` or `address_*` that only a schema stores) would be written through schema-managed
 * persistence or dropped, so it is refused.
 */
const AWS_USER_UPDATE_KEYS: ReadonlySet<string> = new Set([
  ...ADMIN_USER_UPDATE_RESERVED_FIELDS,
  ...Object.keys(PROFILE_ALIASES),
  'registration_state',
]);

/**
 * The update's AWS-only refusals decided on the body alone, before the handler runs: a key outside
 * AWS_USER_UPDATE_KEYS (by its presence; an empty string or null still names a field) and any
 * `user_type` (the update never writes it). A body that is not a JSON object is left to the
 * handler. The e-mail change and the tenant's custom claim schema need the stored account, so they
 * are refused after authentication (aws-admin-user-update-restrictions.ts).
 */
async function awsUserUpdateRequestRefusal(request: Request): Promise<Response | null> {
  let body: unknown;
  try {
    body = JSON.parse(await request.clone().text());
  } catch {
    return null;
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  if (Object.keys(body).some((key) => !AWS_USER_UPDATE_KEYS.has(key)))
    return invalidRequest('aws_admin_user_custom_fields_unsupported');
  if (Object.hasOwn(body, 'user_type')) return invalidRequest('aws_admin_user_type_unsupported');
  return null;
}

/** `PUT /api/admin/users/:id` (the M5 shape above). */
const USER_UPDATE_PATH = new RegExp(`^/api/admin/users/(?!operations$)${PARAM}$`, 'u');

/** `POST /api/admin/users/:id/suspend|lock|activate` (the M5 shapes above). */
const USER_LIFECYCLE_PATH = new RegExp(
  `^/api/admin/users/(?!operations/)${PARAM}/(?:suspend|lock|activate)$`,
  'u'
);

/**
 * A lifecycle transition on AWS: `reason_detail` is not stored here (the operational log it goes
 * to needs Control permits the AWS control port does not give), so it is removed from the body
 * before the handler, which then makes no attempt; every successful answer says so with
 * `reason_detail_stored: false`. A body that is not a JSON object is passed on unchanged.
 */
async function awsLifecycleRequest(
  request: Request,
  send: (request: Request) => Promise<Response>
): Promise<Response> {
  let forwarded = request;
  try {
    const body: unknown = JSON.parse(await request.clone().text());
    if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
      const rest = { ...(body as Record<string, unknown>) };
      delete rest.reason_detail;
      const headers = new Headers(request.headers);
      headers.delete('content-length');
      forwarded = new Request(request, { headers, body: JSON.stringify(rest) });
    }
  } catch {
    // Not JSON: the handler answers it as on Cloudflare.
  }
  const response = await send(forwarded);
  if (response.status < 200 || response.status >= 300) return response;
  let answer: unknown;
  try {
    answer = await response.clone().json();
  } catch {
    return response;
  }
  if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) return response;
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  return new Response(JSON.stringify({ ...answer, reason_detail_stored: false }), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * The caller supplies an Env backed by durable AWS services and a waitUntil context. Ingress
 * must pass the original HTTPS URL and trusted tenant host. Anything outside the profile is
 * answered 404 before the app runs.
 */
export function fetchAwsAdminApi(
  request: Request,
  env: Env,
  context: ExecutionContext,
  profileName: AwsAdminApiProfileName = DEFAULT_AWS_ADMIN_API_PROFILE,
  options: AwsAdminApiRequestOptions = {}
): Response | Promise<Response> {
  const startedAt = options.startedAtMs ?? (options.nowMs ?? Date.now)();
  const pathname = new URL(request.url).pathname;
  if (!isAwsAdminApiRoute(request.method, pathname, profileName)) {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  const profileEnv = envWithSurface(env, profileName);
  if (!USER_WRITE_PROFILES.has(profileName)) return worker.fetch(request, profileEnv, context);
  return fetchWithAccountDirectory(request, profileEnv, context, pathname, startedAt, options);
}

async function fetchWithAccountDirectory(
  request: Request,
  env: Env,
  context: ExecutionContext,
  pathname: string,
  startedAt: number,
  options: AwsAdminApiRequestOptions
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method === 'POST' && pathname === '/api/admin/users') {
    const refusal = await awsUsersRequestRefusal(request);
    if (refusal) return refusal;
  }
  if (method === 'PUT' && USER_UPDATE_PATH.test(pathname)) {
    const refusal = await awsUserUpdateRequestRefusal(request);
    if (refusal) return refusal;
  }
  const directoryEnv = options.accountDirectoryEnv;
  if (!directoryEnv?.ACCOUNT_STORES) throw new Error('aws_admin_api_account_directory_unavailable');
  // Per request: the directory's deadline is this request's.
  const requestEnv: Env = {
    ...env,
    ACCOUNT_DIRECTORY: createInProcessAccountDirectory(
      { resolver: directoryEnv.ACCOUNT_STORES, env: directoryEnv },
      {
        deadlineMs: startedAt + AWS_ADMIN_ACCOUNT_DIRECTORY_BUDGET_MS,
        ...(options.nowMs ? { nowMs: options.nowMs } : {}),
      }
    ),
    // The update's refusals that need the stored account (after authentication).
    ADMIN_USER_UPDATE_RESTRICTIONS: AWS_ADMIN_USER_UPDATE_RESTRICTIONS_ENABLED,
    // The host waits for background work before it answers: what a request starts there (a
    // tenant's provisioning) hands over to the scheduled task at this moment.
    REQUEST_BACKGROUND_DEADLINE_MS: startedAt + AWS_ADMIN_REQUEST_BACKGROUND_BUDGET_MS,
  };
  if (method === 'POST' && USER_LIFECYCLE_PATH.test(pathname))
    return awsLifecycleRequest(request, async (forwarded) =>
      worker.fetch(forwarded, requestEnv, context)
    );
  return worker.fetch(request, requestEnv, context);
}

export {
  AWS_ADMIN_TASK_BOUNDS_MS,
  AWS_ADMIN_TASK_EVENT,
  AWS_ADMIN_TASK_UNIT_KEY,
  isAwsAdminTaskEvent,
  runAwsAdminTaskStateSweepTick,
  runAwsAdminTaskTick,
  runAwsScheduledPlatformMaintenance,
  type AwsAdminTaskLogger,
  type AwsAdminTaskPlatformMaintenanceHooks,
  type AwsAdminTaskStateStore,
  type AwsAdminTaskStateSweep,
  type AwsAdminTaskTickInput,
  type AwsAdminTaskTickResult,
} from './aws-admin-task';
