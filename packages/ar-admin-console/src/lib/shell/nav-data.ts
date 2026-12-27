/**
 * Information architecture: every area (top-level category) and item (left nav) the console
 * knows about. Ported from the admin UI redesign mock (private/admin-ui-redesign-2026), which is
 * where the structure was decided.
 *
 * Labels are message keys. Edit this file (not the shell components) to change the navigation.
 */
import type { NavArea, TopEntry } from './nav-types';

export const TENANT_AREAS: readonly NavArea[] = [
	{
		id: 'overview',
		label: 'nav.overview',
		icon: 'gauge',
		scope: 'tenant',
		children: []
	},
	{
		id: 'users',
		label: 'nav.users',
		icon: 'users',
		scope: 'enduser',
		children: [
			{
				id: 'all',
				label: 'nav.users.all',
				group: 'nav.group.people',
				platform: 'lookup',
				details: true,
				requires: { permission: 'admin:users:read' }
			},
			{
				id: 'agents',
				label: 'nav.users.agents',
				group: 'nav.group.people',
				platform: 'lookup'
			},
			{
				id: 'groups',
				label: 'nav.users.groups',
				group: 'nav.group.people',
				platform: 'tenant',
				requires: { permission: 'admin:groups:read' },
				// …/groups/<id>: a group's page (members, roles, nesting, dynamic rule).
				details: true
			},
			{
				id: 'lifecycle',
				label: 'nav.users.lifecycle',
				group: 'nav.group.lifecycle',
				platform: 'tenant'
			},
			{
				id: 'invitations',
				label: 'nav.users.invitations',
				group: 'nav.group.lifecycle',
				platform: 'tenant'
			},
			{
				id: 'sessions',
				label: 'nav.users.sessions',
				group: 'nav.group.handling',
				platform: 'lookup',
				requires: { permission: 'admin:sessions:read' }
			},
			{
				id: 'support',
				label: 'nav.users.support',
				group: 'nav.group.handling',
				platform: 'lookup'
			}
		]
	},
	{
		id: 'access',
		label: 'nav.access',
		icon: 'shield',
		scope: 'enduser',
		children: [
			{
				id: 'apis',
				label: 'nav.access.protectedResources',
				group: 'nav.access.group.protected',
				platform: 'tenant',
				requires: { permission: 'admin:roles:read' },
				details: true
			},
			{
				id: 'roles',
				label: 'nav.access.roles',
				group: 'nav.access.group.grants',
				platform: 'tenant',
				requires: { permission: 'admin:roles:read' },
				// …/roles/<id> and …/roles/new: a role's page.
				details: true
			},
			{
				id: 'role-rules',
				label: 'nav.access.roleRules',
				group: 'nav.access.group.grants',
				platform: 'tenant',
				requires: { permission: 'admin:roles:read' },
				details: true
			},
			{
				id: 'relationships',
				label: 'nav.access.relationships',
				group: 'nav.access.group.grants',
				platform: 'tenant',
				// As the API: reading `admin:roles:read`, changing `admin:roles:write`.
				requires: { permission: 'admin:roles:read' },
				// …/relationships/definitions/<id> and …/definitions/new: a definition's page.
				details: true
			},
			{
				id: 'policies',
				label: 'nav.access.policies',
				group: 'nav.access.group.grants',
				platform: 'tenant',
				// As the API: reading `admin:roles:read`, changing `admin:roles:write`.
				requires: { permission: 'admin:roles:read' },
				// …/policies/<id> and …/policies/new: a policy's page.
				details: true
			},
			{
				id: 'authorization',
				label: 'nav.set.authorization',
				group: 'nav.access.group.grants',
				platform: 'tenant',
				// The settings of these categories, or the Check API keys (their read or write permission).
				requires: {
					settings: ['feature-flags', 'check', 'groups', 'tokens'],
					anyPermission: ['admin:security:read', 'admin:security:write']
				}
			},
			{
				id: 'schema-setting',
				label: 'nav.data.schema',
				group: 'nav.access.group.attributes',
				platform: 'template'
			},
			{
				id: 'profiles',
				label: 'nav.data.profiles',
				group: 'nav.access.group.attributes',
				platform: 'template'
			},
			{
				id: 'mapping-sets',
				label: 'nav.data.mappingSets',
				group: 'nav.access.group.attributes',
				platform: 'template',
				details: true,
				requires: { permission: 'admin:settings:read' }
			},
			{
				id: 'access-check',
				label: 'nav.access.accessCheck',
				spaced: true,
				platform: 'tenant',
				// As the page (authzAccess().check) and the API: either read permission opens it.
				requires: { anyPermission: ['admin:roles:read', 'admin:groups:read'] }
			}
		]
	},
	{
		id: 'applications',
		label: 'nav.applications',
		icon: 'app',
		scope: 'client',
		children: [
			{
				id: 'all',
				label: 'nav.apps.all',
				platform: 'template',
				ownsSide: true
			}
		]
	},
	{
		id: 'authentication',
		label: 'nav.authentication',
		icon: 'key',
		scope: 'tenant',
		children: [
			{
				id: 'methods',
				label: 'nav.auth.methods',
				group: 'nav.group.signin',
				details: true
			},
			{
				id: 'social',
				label: 'nav.auth.social',
				group: 'nav.group.signin'
			},
			{
				id: 'enterprise',
				label: 'nav.auth.enterprise',
				group: 'nav.group.signin',
				platform: 'tenant',
				// The SAML settings (those categories), or the tenant's own SAML identity below them
				// (its read permission): either opens the page.
				requires: {
					settings: ['federation', 'institution'],
					permission: 'admin:saml_providers:read'
				}
			},
			{
				id: 'directory',
				label: 'nav.auth.directory',
				group: 'nav.group.signin',
				requires: { permission: 'admin:directory_auth:read' }
			},
			{
				id: 'session-profiles',
				label: 'nav.auth.sessionProfiles',
				group: 'nav.group.sessionToken',
				// In platform scope: the platform's session profiles and its Default.
				details: true,
				// The profiles API answers to the session settings' access (SSO is held with them).
				requires: { settings: ['session'] }
			},
			{
				id: 'logout',
				label: 'nav.auth.logout',
				group: 'nav.group.sessionToken',
				platform: 'tenant',
				requires: { settings: ['session'] }
			},
			{
				id: 'tokens',
				label: 'nav.auth.tokens',
				group: 'nav.group.sessionToken',
				platform: 'tenant',
				requires: { settings: ['oauth', 'tokens', 'security', 'federation', 'assurance'] }
			},
			{
				id: 'signing-keys',
				label: 'nav.set.signingKeys',
				group: 'nav.group.sessionToken',
				platform: 'tenant'
			},
			{
				id: 'protection',
				label: 'nav.auth.protection',
				spaced: true,
				platform: 'tenant',
				requires: { settings: ['rate-limit'] }
			}
		]
	},
	{
		id: 'customization',
		label: 'nav.customization',
		icon: 'brush',
		scope: 'tenant',
		children: [
			{
				id: 'branding',
				label: 'nav.custom.branding',
				group: 'nav.group.look',
				// The theme editor: …/branding/new and …/branding/<theme id>.
				details: true
			},
			{
				id: 'login-ui',
				label: 'nav.custom.loginUi',
				group: 'nav.group.look'
			},
			{
				id: 'screens',
				label: 'nav.custom.screens',
				group: 'nav.group.look',
				// The screen builder: …/screens/new and …/screens/<screen id>.
				details: true
			},
			{
				id: 'account-page',
				label: 'nav.custom.accountPage',
				group: 'nav.group.look',
				// The account page editor: …/account-page/<page id>.
				details: true
			},
			{
				id: 'launchers',
				label: 'nav.custom.launchers',
				group: 'nav.group.docs',
				// The launcher editor: …/launchers/new and …/launchers/<launcher id>.
				details: true
			},
			{
				id: 'statements',
				label: 'nav.custom.statements',
				group: 'nav.group.docs',
				// The statement page: …/statements/new and …/statements/<statement id>.
				details: true
			},
			{
				id: 'emails',
				label: 'nav.custom.emails',
				spaced: true,
				requires: { permission: 'admin:settings:read' }
			}
		]
	},
	{
		id: 'monitoring',
		label: 'nav.monitoring',
		icon: 'activity',
		scope: 'tenant',
		children: [
			{
				id: 'audit',
				label: 'nav.mon.audit',
				requires: { permission: 'admin:audit:read' }
			},
			{
				id: 'admin-activity',
				label: 'nav.mon.adminActivity',
				requires: { permission: 'admin:admin_audit:read' }
			},
			{
				id: 'log-platform',
				label: 'nav.mon.logPlatform',
				requires: { permission: 'admin:admin_logging:overview:read' }
			},
			{
				id: 'system',
				label: 'nav.mon.system',
				requires: { permission: 'admin:system_logs:read' }
			},
			{
				id: 'deliveries',
				label: 'nav.mon.deliveries',
				requires: { permission: 'admin:email_deliveries:read' }
			},
			{
				id: 'runtime',
				label: 'nav.set.runtime'
			}
		]
	},
	{
		id: 'integrations',
		label: 'nav.integrations',
		icon: 'plug',
		scope: 'tenant',
		children: [
			{
				id: 'plugins',
				label: 'nav.int.plugins',
				details: true
			},
			{
				id: 'notifications',
				label: 'nav.int.notifications'
			}
		]
	},
	{
		id: 'settings',
		label: 'nav.settings',
		icon: 'gear',
		scope: 'tenant',
		children: [
			{
				id: 'general',
				label: 'nav.set.general',
				group: 'nav.group.basics',
				platform: 'tenant'
			},
			{
				id: 'tenant-config',
				label: 'nav.set.tenantConfig',
				group: 'nav.group.basics'
			},
			{
				id: 'domains',
				label: 'nav.set.domains',
				group: 'nav.group.basics',
				platform: 'tenant'
			},
			{
				id: 'compliance',
				label: 'nav.set.compliance',
				group: 'nav.group.basics'
			},
			{
				id: 'credential-issuance',
				label: 'nav.set.credentialIssuance',
				group: 'nav.group.basics',
				// Whether end users may be issued an identity credential (not the admin credential).
				requires: { permission: 'admin:settings:read' }
			},
			{
				id: 'team',
				label: 'nav.set.team',
				group: 'nav.group.admins',
				platform: 'tenant',
				// The administrators (their read permission) or how they sign in (those settings).
				requires: {
					settings: ['session', 'security', 'admin-invitations', 'machine-access'],
					permission: 'admin:admin_users:read'
				},
				// …/team/invite (later, an administrator's page).
				details: true
			},
			{
				id: 'team-groups',
				label: 'nav.set.teamGroups',
				group: 'nav.group.admins',
				platform: 'tenant',
				requires: { permission: 'admin:admin_users:read' },
				// …/team-groups/<id>: a group's page.
				details: true
			},
			{
				id: 'team-roles',
				label: 'nav.set.teamRoles',
				group: 'nav.group.admins',
				platform: 'tenant',
				requires: { permission: 'admin:admin_roles:read' },
				// …/team-roles/<id> and …/team-roles/new: a role's page.
				details: true
			},
			{
				id: 'team-ip-allowlist',
				label: 'nav.set.teamIpAllowlist',
				group: 'nav.group.admins',
				platform: 'tenant',
				// Which addresses the tenant's administrators may sign in from (not end users).
				requires: { permission: 'admin:ip_allowlist:read' }
			}
		]
	}
];

export const PLATFORM_AREAS: readonly NavArea[] = [
	{
		id: 'plat-overview',
		label: 'nav.platArea.overview',
		icon: 'gauge',
		scope: 'platform',
		children: []
	},
	{
		id: 'plat-tenants',
		label: 'nav.platArea.tenants',
		icon: 'building',
		scope: 'platform',
		children: [
			{
				id: 'list',
				label: 'nav.pt.list',
				// Creating a tenant starts from the list; copying one from its page.
				details: true
			},
			{
				id: 'discovery',
				label: 'nav.auth.discovery'
			},
			{
				id: 'domains',
				label: 'nav.pt.domains'
			},
			{
				id: 'invitations',
				label: 'nav.pt.invitations'
			}
		]
	},
	{
		id: 'plat-admins',
		label: 'nav.platArea.admins',
		icon: 'users',
		scope: 'platform',
		children: [
			{
				id: 'users',
				label: 'nav.pa.users',
				details: true
			},
			{
				id: 'roles',
				label: 'nav.pa.roles',
				details: true
			},
			{
				id: 'sign-in',
				label: 'nav.pa.signIn'
			},
			{
				id: 'attributes',
				label: 'nav.pa.attributes',
				// The page also asks for `admin:admin_roles:read`, as the API's two checks do.
				requires: { permission: 'admin:admin_users:read' }
			},
			{
				id: 'relationships',
				label: 'nav.pa.relationships',
				requires: { permission: 'admin:admin_roles:read' }
			},
			{
				id: 'policies',
				label: 'nav.pa.policies',
				requires: { permission: 'admin:admin_roles:read' },
				// …/policies/<id> and …/policies/new: a policy's page.
				details: true
			},
			{
				id: 'machine',
				label: 'nav.pa.machine',
				details: true
			},
			{
				id: 'agents',
				label: 'nav.pa.agents',
				// The agents (their grants) or the agent settings: either read permission opens it.
				requires: { anyPermission: ['admin:agent_grants:read', 'admin:agent_settings:read'] },
				// …/agents/<id>: a grant's page.
				details: true
			}
		]
	},
	{
		id: 'plat-infra',
		label: 'nav.platArea.infra',
		icon: 'stack',
		scope: 'platform',
		children: [
			{
				id: 'releases',
				label: 'nav.pi.releases'
			},
			{
				id: 'database-connections',
				label: 'nav.data.sources',
				requires: { permission: 'admin:database_connections:list' },
				// …/database-connections/<id>: a connection's page.
				details: true
			},
			{
				id: 'scale',
				label: 'nav.pi.scale',
				// The page also asks for the super admin role, as the API does.
				requires: { permission: 'admin:settings:read' }
			},
			{
				id: 'storage',
				label: 'nav.pi.storage'
			},
			{
				id: 'backup',
				label: 'nav.pi.backup',
				details: true
			},
			{
				id: 'jobs',
				label: 'nav.pi.jobs',
				details: true
			}
		]
	},
	{
		id: 'plat-approvals',
		label: 'nav.platArea.approvals',
		icon: 'check',
		scope: 'platform',
		children: [
			{
				id: 'queue',
				label: 'nav.pv.queue',
				details: true
			},
			{
				id: 'elevations',
				label: 'nav.pv.elevations'
			}
		]
	}
];

/** Header categories in tenant scope. `merges` shows several areas under one category. */
export const TENANT_TOPNAV: readonly TopEntry[] = [
	{
		id: 'overview'
	},
	{
		id: 'applications'
	},
	{
		id: 'users'
	},
	{
		id: 'access'
	},
	{
		id: 'authentication'
	},
	{
		id: 'customization'
	},
	{
		id: 'operate',
		label: 'nav.cluster.operate',
		icon: 'activity',
		scope: 'tenant',
		merges: ['monitoring', 'integrations']
	},
	{
		id: 'settings'
	}
];

/**
 * Header categories in platform scope. The platform's own come first; the `inherited` ones after
 * them hold the defaults every tenant starts from.
 */
export const PLATFORM_TOPNAV: readonly TopEntry[] = [
	{
		id: 'plat-overview'
	},
	{
		id: 'plat-tenants'
	},
	{
		id: 'plat-admins'
	},
	{
		id: 'plat-infra'
	},
	{
		id: 'plat-approvals'
	},
	{
		id: 'applications',
		inherited: true
	},
	{
		id: 'users',
		inherited: true
	},
	{
		id: 'access',
		inherited: true
	},
	{
		id: 'configure',
		label: 'nav.cluster.configure',
		icon: 'gear',
		scope: 'tenant',
		merges: ['authentication', 'customization'],
		inherited: true
	},
	{
		id: 'operate',
		label: 'nav.cluster.operate',
		icon: 'activity',
		scope: 'tenant',
		merges: ['monitoring', 'integrations', 'settings'],
		inherited: true
	}
];
