import type { jaPlatformAdmins } from './ja';

export const enPlatformAdmins: Record<keyof typeof jaPlatformAdmins, string> = {
	'pa.home.failed': 'Could not find out this environment’s default tenant.',
	'pa.roles.needsUsersRead':
		'Permission to view administrators (admin:admin_users:read) is needed to confirm this environment’s default tenant.',
	'pa.list.desc':
		'Administrators with a role for every tenant. They belong to this environment’s default tenant.',
	'pa.col.roles': 'Roles for every tenant',
	'pa.last':
		'This administrator cannot be suspended or deleted: no active platform administrator would remain, or only ones whose role ends. Invite another super administrator first.',
	'pa.scope.home': 'Default tenant',
	'pa.grant.desc':
		'Gives this administrator the role directly, for every tenant. A super administrator can only be added by invitation.',
	'pa.invite.scope':
		'The role applies to every tenant. The person invited will belong to this environment’s default tenant.',
	'pa.elsewhere.title': 'Administrators who belong to another tenant',
	'pa.elsewhere.desc':
		'They hold a role for every tenant but do not belong to the default tenant. To change one, select their tenant and open Administrators under Settings.',
	'pa.elsewhere.tenant': 'Belongs to',
	'pa.roles.desc':
		'Roles that can be given for every tenant. The built-in ones are shared by every tenant; the custom ones are those of this environment’s default tenant.',
	'pa.roles.holders':
		'Lists only the administrators of the default tenant who were given the role directly, not those who hold it through a group.',
	'pa.roles.delete':
		'Deletes this role of the default tenant. It cannot be deleted while an administrator holds it. This cannot be undone.',
	'pa.kind.custom': 'Custom',

	'pi.title': 'Sign-up invitations',
	'pi.desc':
		'Links for signing up to a tenant as an end user. Invitations of administrators are not included.',
	'pi.cut': 'For a tenant with many invitations, only the newest 100 are shown.',
	'pi.tenant.all': 'Every tenant',
	'pi.showExpired': 'Show expired ones too',
	'pi.col.invitee': 'Invited',
	'pi.col.tenant': 'Tenant',
	'pi.col.gives': 'Given on sign-up',
	'pi.col.state': 'Status',
	'pi.col.uses': 'Uses',
	'pi.col.expires': 'Expires',
	'pi.col.actions': 'Actions for the invitation of {name}',
	'pi.anyone': 'Anyone with the link',
	'pi.nothing': 'Nothing',
	'pi.group': 'Group: {id}',
	'pi.uses.unlimited': '{count} (no limit)',
	'pi.state.open': 'Open',
	'pi.state.used': 'Used',
	'pi.state.expired': 'Expired',
	'pi.empty': 'No invitations',
	'pi.loadFailed': 'Could not load the invitations.',
	'pi.unavailable': 'Tenant invitations are not available in this environment',
	'pi.unread': 'Could not load the invitations of these tenants: {tenants}',
	'pi.cancel': 'Cancel invitation',
	'pi.cancel.title': 'Cancel the invitation of {name}?',
	'pi.cancel.body':
		'The invitation link to {tenant} stops working and the invitation disappears from the list. This cannot be undone.',
	'pi.cancelled': 'Invitation cancelled'
};
