/**
 * Where every Admin API beyond the Settings API will be used: its dedicated settings APIs, the
 * records admins create and look up, the actions they run and the logs they read. Operations
 * (api-operations.ts, generated from the specs) are grouped by path prefix, and each group is
 * placed on a page of the navigation, like the settings in inventory.ts. `placement.test.ts`
 * checks that every operation falls in exactly one group.
 *
 * Reviewed in Storybook (Pages › Settings map), beside the settings of each page. Group names
 * are working English names.
 *
 * A path belongs to the group with the longest matching prefix (a prefix matches the path
 * itself and the paths below it).
 */
import { API_OPERATIONS, type ApiOperation } from './api-operations';
import type { DraftPage } from './inventory';

export type ApiKind =
	/** A dedicated settings API: one configuration document, read and saved as a whole. */
	| 'settings'
	/** Records admins create, list and edit (users, apps, roles, …). */
	| 'records'
	/** Actions and long-running operations (jobs, rotations, backups, clean-ups). */
	| 'actions'
	/** Logs, statistics and status to read. */
	| 'monitoring'
	/** The Settings API itself (the settings of every page), and its history. */
	| 'settings-api'
	/** The signed-in admin's own account and session. */
	| 'account'
	/** Used by agents or by people outside the console (approval portals, health). */
	| 'outside';

export interface ApiGroup {
	id: string;
	name: string;
	kind: ApiKind;
	/** A page of the navigation or of the draft (inventory.ts), or one of API_PAGES. */
	page: string;
	/** Path prefixes; see the file comment. */
	paths: readonly string[];
	/** Settings API keys that hold the same values (the older dedicated API of those settings). */
	overlaps?: string;
	note?: string;
}

/** One API group on a page of the settings map, with its operations. */
export interface ApiRow {
	/** Number across the whole map (A1…), for pointing at a group in a review. */
	no: number;
	group: ApiGroup;
	operations: readonly ApiOperation[];
}

/** Pages only the API inventory uses. */
export const API_PAGES: readonly DraftPage[] = [
	{ id: 'overview', title: 'Overview (dashboard)', scope: 'tenant' },
	{ id: 'plat-overview', title: 'Platform overview (dashboard)', scope: 'platform' },
	{
		id: 'account',
		title: 'My account (header menu)',
		proposed: true,
		scope: 'tenant',
		note: 'The signed-in admin: passkeys, session, agent consents.'
	},
	{
		id: 'settings-api',
		title: 'Settings API (every settings page)',
		scope: 'tenant',
		note: 'What the settings pages read and save, with history and roll-back.'
	},
	{
		id: 'outside',
		title: 'Not a console page',
		scope: 'platform',
		note: 'Called by agents, by approvers through links, or by monitoring.'
	}
];

const A = '/api/admin';

export const API_GROUPS: readonly ApiGroup[] = [
	// -------------------------------------------------------------------------------------------
	// Overview
	{
		id: 'stats',
		name: 'Dashboard statistics',
		kind: 'monitoring',
		page: 'overview',
		paths: [`${A}/stats`, `${A}/access-control/stats`]
	},

	// -------------------------------------------------------------------------------------------
	// Users
	{
		id: 'users',
		name: 'Users',
		kind: 'records',
		page: 'users/all',
		paths: [`${A}/users`, `${A}/device-secrets`],
		note: 'One user’s tabs: roles, relationships, consents, sessions, devices, legal holds, PII, avatar.'
	},
	{
		id: 'user-jobs',
		name: 'User import and bulk update',
		kind: 'actions',
		page: 'users/all',
		paths: [`${A}/jobs/users`]
	},
	{
		id: 'service-groups',
		name: 'Dynamic group rules (service-group catalog)',
		kind: 'records',
		page: 'users/groups',
		paths: [`${A}/service-groups`],
		note: 'A dynamic group’s rule and evaluation status, on the group’s Dynamic rule tab.'
	},
	{
		id: 'groups',
		name: 'Groups',
		kind: 'records',
		page: 'users/groups',
		paths: [`${A}/groups`],
		note: 'End-user groups: members and the roles granted to a group. One user’s groups: /users/{id}/groups.'
	},
	{
		id: 'guests',
		name: 'Guest accounts and retention',
		kind: 'records',
		page: 'users/lifecycle',
		paths: [`${A}/guest-users`, `${A}/account-lifecycle`]
	},
	{
		id: 'end-user-sessions',
		name: 'Sessions',
		kind: 'records',
		page: 'users/sessions',
		paths: [`${A}/sessions`],
		note: 'End users’ sessions of the tenant (the spec’s summaries say “admin sessions”: the admin view of them).'
	},
	{
		id: 'tenant-invitations',
		name: 'Tenant invitations',
		kind: 'records',
		page: 'users/invitations',
		paths: [`${A}/tenants/{id}/invitations`],
		note: 'Also under Platform › Tenants › Invitations.'
	},
	{
		id: 'support-ops',
		name: 'Support operations',
		kind: 'actions',
		page: 'users/support',
		paths: [`${A}/support-ops`, `${A}/investigations`]
	},
	{
		id: 'review-tasks',
		name: 'Review tasks (resolution center)',
		kind: 'records',
		page: 'outside',
		paths: [`${A}/identity-mapping/review-tasks`, `${A}/identity-mapping/review-task-groups`],
		note: 'No console page: the Resolution center was removed from the navigation (nothing creates review tasks yet).'
	},

	// -------------------------------------------------------------------------------------------
	// Access control
	{
		id: 'check-api-keys',
		name: 'Check API keys',
		kind: 'records',
		page: 'access/authorization',
		paths: [`${A}/check-api-keys`],
		note: 'Created, listed and revoked on Settings → Authorization.'
	},
	{
		id: 'access-check',
		name: 'Access check (administrators)',
		kind: 'actions',
		page: 'access/access-check',
		paths: [`${A}/access-check`]
	},
	{ id: 'roles', name: 'Roles', kind: 'records', page: 'access/roles', paths: [`${A}/roles`] },
	{
		id: 'role-rules',
		name: 'Role assignment rules',
		kind: 'records',
		page: 'access/role-rules',
		paths: [`${A}/role-assignment-rules`]
	},
	{
		id: 'user-attributes',
		name: 'User attributes (verified)',
		kind: 'records',
		page: 'access/authorization',
		paths: [`${A}/attributes`],
		note: 'No console page manages these records yet: only the switch (feature.enable_verified_attributes) is on Settings → Authorization.'
	},
	{
		id: 'rebac',
		name: 'Relationships (definitions and tuples)',
		kind: 'records',
		page: 'access/relationships',
		paths: [`${A}/rebac`],
		note: 'Tuples, definitions (builder with a JSON fallback; unusable stored ones are marked) and a check, under /api/admin/rebac. Reading takes admin:roles:read; creating, changing and checking admin:roles:write; deleting admin:roles:delete. Relationships count while feature.enable_rebac is on (Settings → Authorization). Members-of-group subjects are shown as the group, not expanded.'
	},
	{
		id: 'policy-rules',
		name: 'Policy rules',
		kind: 'records',
		page: 'access/policies',
		paths: [`${A}/policies`],
		note: 'The tenant’s custom rules the Check API evaluates when feature.enable_abac is on.'
	},
	{
		id: 'resource-permissions',
		name: 'ID-level permissions',
		kind: 'records',
		page: 'access/policies',
		paths: [`${A}/resource-permissions`]
	},
	{
		id: 'custom-claims',
		name: 'Custom claims',
		kind: 'records',
		page: 'access/schema-setting',
		paths: [`${A}/custom-claims`]
	},
	{
		id: 'token-claim-rules',
		name: 'Token claim rules',
		kind: 'records',
		page: 'access/schema-setting',
		paths: [`${A}/token-claim-rules`]
	},
	{
		id: 'oidc-scopes',
		name: 'OIDC scopes',
		kind: 'records',
		page: 'access/schema-setting',
		paths: [`${A}/identity-mapping/oidc-scopes`]
	},
	{
		id: 'attribute-dictionary',
		name: 'Attribute fields and groups',
		kind: 'records',
		page: 'access/schema-setting',
		paths: [`${A}/identity-mapping/attribute-fields`, `${A}/identity-mapping/attribute-groups`]
	},
	{
		id: 'mapping-profiles',
		name: 'Source and destination profiles, schemas',
		kind: 'records',
		page: 'access/profiles',
		paths: [
			`${A}/identity-mapping/source-profiles`,
			`${A}/identity-mapping/destination-profiles`,
			`${A}/identity-mapping/catalogs`,
			`${A}/identity-mapping/external-schemas`,
			`${A}/identity-mapping/protocol-schemas`,
			`${A}/identity-mapping/schema-readiness`
		]
	},
	{
		id: 'mapping-sets',
		name: 'Field mapping sets, templates and previews',
		kind: 'records',
		page: 'access/mapping-sets',
		paths: [
			`${A}/identity-mapping`,
			`${A}/platform/identity-mapping`,
			`${A}/identity-mapping/templates`,
			`${A}/identity-mapping/preview`
		]
	},
	{
		id: 'identity-mapping',
		name: 'Identity groups, entitlements, provisioning and source authority',
		kind: 'records',
		page: 'access/mapping-sets',
		paths: [
			`${A}/identity-mapping/entitlements`,
			`${A}/identity-mapping/provisioning-assignment-rules`,
			`${A}/identity-mapping/source-authority-contracts`,
			`${A}/identity-mapping/lifecycle-signals`
		],
		note: 'No legacy page; placement to decide.'
	},
	{
		id: 'persistent-identifiers',
		name: 'Persistent identifier keys and imports',
		kind: 'records',
		page: 'access/mapping-sets',
		paths: [
			`${A}/identifiers/key-registries`,
			`${A}/identifiers/hash-key`,
			`${A}/identifiers/salts`,
			`${A}/identifiers/sources`,
			`${A}/identifiers/stores`,
			`${A}/identifiers/exceptions`
		],
		note: 'No page of its own: persistent identifiers are set up in a mapping step.'
	},
	{
		id: 'access-trace',
		name: 'Access trace',
		kind: 'monitoring',
		page: 'access/access-check',
		paths: [`${A}/access-trace`]
	},

	// -------------------------------------------------------------------------------------------
	// Applications
	{
		id: 'clients',
		name: 'Apps (OAuth/OIDC clients)',
		kind: 'records',
		page: 'applications/all',
		paths: [`${A}/clients`, `${A}/effective-policy`],
		note: 'Connection General edits public profile, grants, logout, public RP keys and exchange policy via tenant-scoped Admin client PUT with expected_updated_at. Mapping has its own node. Token lifetimes, refresh and security use client Settings API categories with ifMatch. Private keys are never registered; secrets use their separate lifecycle.'
	},
	{
		id: 'client-presets',
		name: 'App profile presets and trust policies',
		kind: 'records',
		page: 'applications/all',
		paths: [`${A}/client-profile-presets`, `${A}/client-trust-policies`]
	},
	{
		id: 'flows',
		name: 'Service flows',
		kind: 'records',
		page: 'applications/all',
		paths: [`${A}/flows`, `${A}/flow-assignments`]
	},
	{
		id: 'webhooks',
		name: 'Webhooks',
		kind: 'records',
		page: 'applications/all',
		paths: [`${A}/webhooks`]
	},
	{
		id: 'registration-tokens',
		name: 'Registration and SCIM tokens',
		kind: 'records',
		page: 'applications/all',
		paths: [`${A}/iat-tokens`, `${A}/scim-tokens`]
	},
	{
		id: 'scim-settings',
		name: 'Inbound SCIM settings',
		kind: 'settings',
		page: 'applications/all',
		paths: [`${A}/scim-settings`]
	},
	{
		id: 'verifiable-credentials',
		name: 'Credential profiles and issued credentials',
		kind: 'records',
		page: 'applications/all',
		paths: [`${A}/credential-profiles`, `${A}/vc`],
		note: 'Issuing and verifying flows are service flow connections.'
	},
	{
		id: 'credential-issuance',
		name: 'End-user credential issuance',
		kind: 'settings',
		page: 'settings/credential-issuance',
		paths: [`${A}/credential-issuance`],
		note: 'The end-user and pre-authorized switches, and revoking the credentials issued to one wallet type.'
	},
	{
		id: 'tenant-policy',
		name: 'Tenant policy profile',
		kind: 'settings',
		page: 'authentication/tokens',
		paths: [`${A}/tenant-policy`],
		note: 'Token lifetime caps and PKCE/PAR requirements; overlaps the security.* and oauth.* defaults to be built.'
	},
	{
		id: 'certification-profiles',
		name: 'Certification profiles',
		kind: 'actions',
		page: 'authentication/tokens',
		paths: [`${A}/certification-profiles`]
	},
	{
		id: 'native-sso',
		name: 'Native SSO',
		kind: 'settings',
		page: 'authentication/tokens',
		paths: [`${A}/settings/native-sso`]
	},
	{
		id: 'logout-failures',
		name: 'Failed logout notifications',
		kind: 'monitoring',
		page: 'authentication/session-profiles',
		paths: [`${A}/logout-failures`]
	},

	// -------------------------------------------------------------------------------------------
	// Authentication
	{
		id: 'method-profiles',
		name: 'Authentication method profiles',
		kind: 'records',
		page: 'authentication/methods',
		paths: [`${A}/authentication-method-profiles`, `${A}/platform/authentication-method-profiles`]
	},
	{
		id: 'session-profiles',
		name: 'Session profiles',
		kind: 'records',
		page: 'authentication/session-profiles',
		paths: [`${A}/session-profiles`, `${A}/platform/session-profiles`]
	},
	{
		id: 'external-providers',
		name: 'Social and OIDC providers',
		kind: 'records',
		page: 'authentication/social',
		paths: [`${A}/external-providers`]
	},
	{
		id: 'external-token-refresh',
		name: 'External token refresh',
		kind: 'settings',
		page: 'outside',
		paths: [`${A}/external-token-refresh`],
		note: 'No console page: nothing reads the refreshed upstream tokens yet, and the setting is one platform-wide KV key. Build a per-tenant page when a feature needs these tokens.'
	},
	{
		id: 'saml-providers',
		name: 'SAML providers and metadata',
		note: 'Single connections also use applications/all: preview requires provider-create, import requires metadata-import and trust step-up; import uses the loaded expectedUpdatedAt and returns 409 on conflict. Preview never saves a provider.',
		kind: 'records',
		page: 'authentication/enterprise',
		paths: [
			`${A}/saml-providers`,
			`${A}/saml-metadata`,
			`${A}/saml-federation-sources`,
			`${A}/saml-attribute-presets`
		]
	},
	{
		id: 'saml-settings',
		name: 'SAML settings and local signing',
		kind: 'settings',
		page: 'authentication/enterprise',
		paths: [`${A}/saml-settings`]
	},
	{
		id: 'directory-auth',
		name: 'Directory authentication',
		kind: 'settings',
		page: 'authentication/directory',
		paths: [
			`${A}/tenants/{tenantId}/directory-auth`,
			`${A}/tenants/{tenantId}/directory-connectors`
		],
		note: 'Policy, connectors and their fleet, migration campaigns, pending users, support bundles.'
	},
	{
		id: 'federation-trust',
		name: 'Federation trust sources',
		kind: 'records',
		page: 'applications/all',
		paths: [`${A}/federation/trust-sources`, `${A}/federation/metadata-documents`]
	},
	{
		id: 'security-alerts',
		name: 'Security alerts and threats',
		kind: 'monitoring',
		page: 'authentication/protection',
		paths: [`${A}/security`]
	},
	{
		id: 'rate-limit-override',
		name: 'Rate limit profile override (load tests)',
		kind: 'actions',
		page: 'authentication/protection',
		paths: [`${A}/rate-limits/profile-override`]
	},
	{
		id: 'admin-ip-allowlist',
		name: 'Admin IP allowlist',
		kind: 'records',
		page: 'settings/team-ip-allowlist',
		paths: [`${A}/ip-allowlist`],
		note: 'Restricts admin access, not end users’ sign-in.'
	},

	// -------------------------------------------------------------------------------------------
	// Customization
	{
		id: 'login-ui-themes',
		name: 'Login UI themes',
		kind: 'records',
		page: 'customization/branding',
		paths: [`${A}/login-ui/themes`],
		note: 'Saved themes; applying one writes its values to the login-ui settings.'
	},
	{
		id: 'login-ui-lite-mode',
		name: 'Lite Login UI switch',
		kind: 'actions',
		page: 'customization/login-ui',
		paths: [`${A}/login-ui/lite-mode`],
		note: 'Publishes the mode to the policy store after a readiness check; the settings PATCH refuses login-ui.lite_mode.'
	},
	{
		id: 'login-ui-assets',
		name: 'Login UI images',
		kind: 'actions',
		page: 'customization/login-ui',
		paths: [`${A}/assets`]
	},
	{
		id: 'screens',
		name: 'Screens',
		kind: 'records',
		page: 'customization/screens',
		paths: [`${A}/screens`]
	},
	{
		id: 'launchers',
		name: 'App launchers',
		kind: 'records',
		page: 'customization/launchers',
		paths: [`${A}/launchers`, `${A}/platform/launchers`]
	},
	{
		id: 'sign-in-confirmation',
		name: 'Sign-in confirmation',
		kind: 'records',
		page: 'customization/statements',
		paths: [`${A}/sign-in-confirmation-policies`],
		note: 'The consent policies page was dropped from the navigation (consent redesign); the API stays with the consent statements until it is removed.'
	},
	{
		id: 'consent-statements',
		name: 'Consent statements',
		kind: 'records',
		page: 'customization/statements',
		paths: [`${A}/consent-statements`]
	},
	{
		id: 'email-settings',
		name: 'Email settings',
		kind: 'settings',
		page: 'customization/emails',
		paths: [`${A}/tenants/{tenantId}/email-settings`]
	},

	// -------------------------------------------------------------------------------------------
	// Monitoring
	{
		id: 'audit-logs',
		name: 'Audit log',
		kind: 'monitoring',
		page: 'monitoring/audit',
		paths: [`${A}/audit-logs`]
	},
	{
		id: 'admin-audit-log',
		name: 'Admin activity',
		kind: 'monitoring',
		page: 'monitoring/admin-activity',
		paths: [`${A}/admin-audit-log`]
	},
	{
		id: 'admin-logging',
		name: 'Log platform (status, coverage, policies, sensitive-detail repair)',
		kind: 'monitoring',
		page: 'monitoring/log-platform',
		paths: [`${A}/admin-logging`]
	},
	{
		id: 'system-logs',
		name: 'System logs',
		kind: 'monitoring',
		page: 'monitoring/system',
		paths: [`${A}/system-logs`]
	},
	{
		id: 'operational-logs',
		name: 'Operational logs (reasons recorded with user status changes)',
		kind: 'monitoring',
		page: 'users/all',
		paths: [`${A}/operational-logs`]
	},
	{
		id: 'diagnostic-logging',
		name: 'Diagnostic log export and storage test',
		kind: 'actions',
		page: 'monitoring/diagnostics',
		paths: [`${A}/diagnostic-logging`]
	},
	{
		id: 'email-deliveries',
		name: 'Email deliveries',
		kind: 'monitoring',
		page: 'monitoring/deliveries',
		paths: [`${A}/email-deliveries`]
	},
	{
		id: 'logging-policies',
		name: 'Logging policies, delivery and DLQ',
		kind: 'settings',
		page: 'monitoring/log-settings',
		paths: [`${A}/logging-policies`]
	},
	{
		id: 'logging-settings',
		name: 'Log level and tenant overrides',
		kind: 'settings',
		page: 'monitoring/log-settings',
		paths: [`${A}/settings/logging`]
	},
	{
		id: 'audit-storage',
		name: 'Audit storage, retention and PII',
		kind: 'settings',
		page: 'monitoring/log-settings',
		paths: [`${A}/settings/audit-storage`, `${A}/settings/audit`, `${A}/tenants/{tenantId}/audit`]
	},
	{
		id: 'log-destinations',
		name: 'Log destinations',
		kind: 'records',
		page: 'monitoring/destinations',
		paths: [`${A}/destinations`]
	},
	{
		id: 'storage-destinations',
		name: 'Storage destinations',
		kind: 'records',
		page: 'monitoring/destinations',
		paths: [`${A}/storage-destinations`]
	},

	// -------------------------------------------------------------------------------------------
	// Integrations
	{
		id: 'plugins',
		name: 'Plugins',
		kind: 'records',
		page: 'integrations/plugins',
		paths: [`${A}/plugins`, `${A}/platform/plugins`],
		note: 'Platform plugins (…/platform/plugins) are the same page in platform scope.'
	},
	{
		id: 'notices',
		name: 'Header notices and announcements',
		kind: 'records',
		page: 'integrations/notifications',
		paths: [`${A}/notices`],
		note: 'What the header’s notification area reads: open notices for the signed-in admin, dismissed (information) or resolved (the rest), and announcements admins publish.'
	},
	{
		id: 'notice-channels',
		name: 'Slack channels for notices',
		kind: 'records',
		page: 'integrations/notifications',
		paths: [`${A}/notice-channels`],
		note: 'Incoming Webhook channels that receive notices; the webhook URL is write-only and never returned.'
	},
	{
		id: 'notifications',
		name: 'Notification center and delivery routes',
		kind: 'records',
		page: 'integrations/notifications',
		paths: [
			`${A}/notifications`,
			`${A}/identity-mapping/operational-notifications`,
			`${A}/identity-mapping/operational-notification-states`
		]
	},

	// -------------------------------------------------------------------------------------------
	// Settings (tenant)
	{
		id: 'tenant-info',
		name: 'Tenant endpoints',
		kind: 'monitoring',
		page: 'settings/general',
		paths: [`${A}/tenants/{id}/info`]
	},
	{
		id: 'signing-keys',
		name: 'Signing key rotation',
		kind: 'actions',
		page: 'authentication/signing-keys',
		paths: [`${A}/signing-keys`]
	},
	{
		id: 'runtime-profiles',
		name: 'Runtime profiles and cache mode',
		kind: 'settings',
		page: 'monitoring/runtime',
		paths: [
			`${A}/runtime-profiles`,
			`${A}/tenants/{id}/runtime-profiles`,
			`${A}/settings/cache-mode`,
			`${A}/settings/ip-security`
		]
	},
	{
		id: 'sharding',
		name: 'Sharding',
		kind: 'settings',
		page: 'monitoring/runtime',
		paths: [
			`${A}/settings/challenge-shards`,
			`${A}/settings/code-shards`,
			`${A}/settings/session-shards`,
			`${A}/settings/revocation-shards`,
			`${A}/settings/region-shards`,
			`${A}/settings/refresh-token-sharding`
		],
		note: 'Platform infrastructure; the legacy page sits under settings.'
	},
	{
		id: 'tenant-domains',
		name: 'Custom domains',
		kind: 'records',
		page: 'settings/domains',
		paths: [`${A}/tenant-vanity-domains`]
	},
	{
		id: 'compliance',
		name: 'Compliance reports and access reviews',
		kind: 'records',
		page: 'settings/compliance',
		paths: [`${A}/compliance`]
	},
	{
		id: 'data-retention',
		name: 'Data retention',
		kind: 'settings',
		page: 'settings/compliance',
		paths: [`${A}/data-retention`, `${A}/tombstones`]
	},
	{
		id: 'admin-invitations',
		name: 'Admin invitations',
		kind: 'records',
		page: 'settings/team',
		paths: [`${A}/admin-invitations`]
	},
	{
		id: 'admin-second-factor-recoveries',
		name: 'Admin security key recoveries',
		kind: 'records',
		page: 'settings/team',
		paths: [`${A}/admin-second-factor-recoveries`]
	},

	// -------------------------------------------------------------------------------------------
	// Settings API itself
	{
		id: 'settings-api-tenant',
		name: 'Tenant settings',
		kind: 'settings-api',
		page: 'settings-api',
		paths: [`${A}/tenants/{tenantId}/settings`]
	},
	{
		id: 'settings-api-client',
		name: 'App settings',
		kind: 'settings-api',
		page: 'settings-api',
		paths: [`${A}/clients/{clientId}/settings`]
	},
	{
		id: 'settings-api-platform',
		name: 'Platform settings',
		kind: 'settings-api',
		page: 'settings-api',
		paths: [`${A}/platform/settings`]
	},
	{
		id: 'settings-api-meta',
		name: 'Catalog, history, roll-back and import of the older stores',
		kind: 'settings-api',
		page: 'settings-api',
		paths: [
			`${A}/settings/meta`,
			`${A}/settings/{category}`,
			`${A}/platform/settings/legacy-import`
		]
	},

	// -------------------------------------------------------------------------------------------
	// Platform: tenants
	{
		id: 'tenants',
		name: 'Tenants and their lifecycle',
		kind: 'records',
		page: 'plat-tenants/list',
		paths: [`${A}/tenants`]
	},
	{
		id: 'tenant-provisioning',
		name: 'Provisioning, cloning and placement migration',
		kind: 'actions',
		page: 'plat-tenants/list',
		paths: [
			`${A}/tenants/{id}/provisioning`,
			`${A}/tenants/{id}/clone`,
			`${A}/tenants/{id}/placement-migrations`,
			`${A}/platform/control-plane/provisioning-authority`,
			`${A}/platform/control-plane/operations`
		]
	},
	{
		id: 'settings-bulk-apply',
		name: 'Bulk apply of settings to several tenants',
		kind: 'actions',
		page: 'plat-tenants/bulk-apply',
		paths: [`${A}/settings/bulk-apply`],
		note: 'Preview, then apply, the same settings to many tenants; the result is per tenant and key, with the previous value for undoing.'
	},
	{
		id: 'platform-domains',
		name: 'Tenant domains and mappings',
		kind: 'records',
		page: 'plat-tenants/domains',
		paths: [`${A}/platform/tenant-domain-mappings`, `${A}/platform/tenant-vanity-domains`]
	},
	{
		id: 'platform-tombstones',
		name: 'Tenant tombstones',
		kind: 'actions',
		page: 'plat-tenants/list',
		paths: [`${A}/platform/tombstones`]
	},

	// -------------------------------------------------------------------------------------------
	// Platform: admins
	{
		id: 'admins',
		name: 'Admins',
		kind: 'records',
		page: 'plat-admins/users',
		paths: [`${A}/admins`],
		note: 'Settings › Team shows the admins of one tenant.'
	},
	{
		id: 'admin-roles',
		name: 'Admin roles and assignments',
		kind: 'records',
		page: 'plat-admins/roles',
		paths: [`${A}/admin-roles`, `${A}/admin-groups`]
	},
	{
		id: 'admin-attributes',
		name: 'Admin attributes',
		kind: 'records',
		page: 'outside',
		paths: [`${A}/admin-attributes`],
		note: 'No console page: nothing reads these when it decides what an administrator may do, so the pages were taken out of the navigation. The page components stay in `src/lib/pages`.'
	},
	{
		id: 'admin-rebac',
		name: 'Admin relationships',
		kind: 'records',
		page: 'outside',
		paths: [`${A}/admin-rebac-definitions`, `${A}/admin-relationships`],
		note: 'No console page: nothing reads these when it decides what an administrator may do, so the pages were taken out of the navigation. The page components stay in `src/lib/pages`.'
	},
	{
		id: 'admin-policies',
		name: 'Admin policies',
		kind: 'records',
		page: 'outside',
		paths: [`${A}/admin-policies`, `${A}/admin-access-control`],
		note: 'No console page: nothing reads these when it decides what an administrator may do, so the pages were taken out of the navigation. The page components stay in `src/lib/pages`.'
	},
	{
		id: 'machine-access',
		name: 'Machine access',
		kind: 'records',
		page: 'plat-admins/machine',
		paths: [`${A}/machine-access`]
	},
	{
		id: 'agent-access',
		name: 'Agent access: grants, plans, baselines, policies, task sets',
		kind: 'records',
		page: 'plat-admins/agents',
		paths: [
			`${A}/agent-grants`,
			`${A}/agent-config-plans`,
			`${A}/agent-bulk-plans`,
			`${A}/agent-baselines`,
			`${A}/agent-scope-policies`,
			`${A}/agent-task-sets`,
			`${A}/agent-templates`,
			`${A}/agent-secret-refs`,
			`${A}/settings/agent`
		]
	},

	// -------------------------------------------------------------------------------------------
	// Platform: infrastructure
	{
		id: 'releases',
		name: 'Release rollout and drift',
		kind: 'actions',
		page: 'plat-infra/releases',
		paths: [
			`${A}/platform/control-plane/release-rollout`,
			`${A}/platform/control-plane/drift-findings`
		]
	},
	{
		id: 'database-connections',
		name: 'Database connections',
		kind: 'records',
		page: 'plat-infra/database-connections',
		paths: [`${A}/database-connections`]
	},
	{
		id: 'scale',
		name: 'Capacity and read replication',
		kind: 'actions',
		page: 'plat-infra/scale',
		paths: [`${A}/platform/control-plane/capacity`, `${A}/platform/read-replication`]
	},
	{
		id: 'storage',
		name: 'Storage topology, shards, PII partitions and keys',
		kind: 'actions',
		page: 'plat-infra/storage',
		paths: [
			`${A}/platform/control-plane/storage-topology`,
			`${A}/platform/control-plane/shard-cleanup`,
			`${A}/platform/control-plane/lookup-hmac`,
			`${A}/settings/pii-partitions`,
			`${A}/platform/settings/pii-partitions`,
			`${A}/settings/domain-hash-keys`,
			`${A}/settings/encryption`
		]
	},
	{
		id: 'backup',
		name: 'Tenant backup, restore and recovery',
		kind: 'actions',
		page: 'plat-infra/backup',
		paths: [
			`${A}/tenant-backups`,
			`${A}/replication-backups`,
			`/api/replication-backups`,
			`${A}/platform/control-plane/tenant-recovery`,
			`${A}/platform/last-resort-recovery`,
			`${A}/tenants/{id}/runtime-registry`
		]
	},
	{ id: 'jobs', name: 'Jobs', kind: 'actions', page: 'plat-infra/jobs', paths: [`${A}/jobs`] },

	// -------------------------------------------------------------------------------------------
	// Platform: approvals
	{
		id: 'approvals',
		name: 'Approval requests',
		kind: 'records',
		page: 'plat-approvals/queue',
		paths: [`${A}/approvals`]
	},
	{
		id: 'agent-elevations',
		name: 'Agent elevations',
		kind: 'actions',
		page: 'plat-approvals/elevations',
		paths: [`${A}/agent-elevations`]
	},

	// -------------------------------------------------------------------------------------------
	// The signed-in admin
	{
		id: 'me',
		name: 'Passkeys, session and agent consents',
		kind: 'account',
		page: 'account',
		paths: [`${A}/me`, `${A}/logout`, '/auth/step-up']
	},

	// -------------------------------------------------------------------------------------------
	// Outside the console
	{
		id: 'agent-surface',
		name: 'Agent read and write tools',
		kind: 'outside',
		page: 'outside',
		paths: [`${A}/agent-read`, `${A}/agent-write`, `${A}/agent-login-handoffs`],
		note: 'Called by agents through their grants.'
	},
	{
		id: 'approval-portals',
		name: 'Approval artifact and receipt portals',
		kind: 'outside',
		page: 'outside',
		paths: ['/api/approval-artifacts', '/api/approval-receipts'],
		note: 'Opened by approvers through links.'
	},
	{
		id: 'service',
		name: 'Health, avatars and API root',
		kind: 'outside',
		page: 'outside',
		paths: ['/health', '/api/health', '/api/avatars', '/api/v1', `${A}/platform/service-site`]
	}
];

/** Whether a prefix covers a path: the path itself or a path below it. */
function covers(prefix: string, path: string): boolean {
	return path === prefix || path.startsWith(`${prefix}/`);
}

/** The group of a path: the one with the longest matching prefix (undefined: none). */
export function groupOf(path: string): ApiGroup | undefined {
	let best: { group: ApiGroup; length: number } | undefined;
	for (const group of API_GROUPS) {
		for (const prefix of group.paths) {
			if (covers(prefix, path) && (!best || prefix.length > best.length)) {
				best = { group, length: prefix.length };
			}
		}
	}
	return best?.group;
}

/** Each group's operations, in spec order. */
export const OPERATIONS_OF: ReadonlyMap<string, readonly ApiOperation[]> = new Map(
	API_GROUPS.map((group) => [group.id, API_OPERATIONS.filter((op) => groupOf(op.path) === group)])
);
