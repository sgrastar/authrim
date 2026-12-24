import type { jaRuntime } from './ja';

export const enRuntime: Record<keyof typeof jaRuntime, string> = {
	'set.section.conformance': 'Conformance testing',
	'set.section.conformance.desc':
		'Only for OpenID certification runs. It applies to every tenant; keep it off in production.',
	'set.k.feature.conformance_enabled': 'Conformance mode',
	'set.k.feature.conformance_enabled.desc':
		'Enables behaviour meant for certification runs; for example, apps the test suite registers without a scope get the standard scopes. Sign-in still goes through the Login UI.',
	'rt.unset': 'Not set',
	'rt.none': 'None',
	'rt.unavailable.title': 'Not available on this deployment',
	'rt.unavailable.body': 'Its Admin API is not served here.',
	'rt.cache.title': 'Cache mode',
	'rt.cache.desc': 'Applies to the whole deployment, whichever tenant is open.',
	'rt.cache.current': 'Current mode',
	'rt.cache.unsaved': 'Nothing is set, so the default applies',
	'rt.cache.mode.fixed': 'Normal',
	'rt.cache.mode.maintenance': 'Maintenance',
	'rt.cache.mode.fixed.desc':
		'For production. Cached data is kept longer, so there are fewer reads.',
	'rt.cache.mode.maintenance.desc':
		'For development and configuration work. Data is kept briefly so changes show up quickly.',
	'rt.cache.switch.fixed': 'Switch to normal mode',
	'rt.cache.switch.maintenance': 'Switch to maintenance mode',
	'rt.cache.confirm.fixed.title': 'Switch to normal mode?',
	'rt.cache.confirm.fixed.body':
		'Every tenant keeps cached data longer, so configuration changes take longer to show up.',
	'rt.cache.confirm.maintenance.title': 'Switch to maintenance mode?',
	'rt.cache.confirm.maintenance.body':
		'Every tenant keeps cached data only briefly, which adds reads. Switch back to normal mode when you are done.',
	'rt.cache.changed.fixed': 'Switched to normal mode',
	'rt.cache.changed.maintenance': 'Switched to maintenance mode',
	'rt.cache.maintenance.title': 'Maintenance mode is on',
	'rt.cache.maintenance.body':
		'Reads are higher than usual. Switch back to normal mode when you are done.',
	'rt.cache.ttl': 'How long data is cached',
	'rt.cache.col.item': 'Data',
	'rt.cache.item.discovery': 'Discovery documents',
	'rt.cache.item.discovery.desc': 'The OpenID Provider metadata apps connect with',
	'rt.cache.item.tenant': 'Tenant profiles',
	'rt.cache.item.tenant.desc': 'Each tenant’s basic behaviour',
	'rt.cache.item.policy': 'Web origins',
	'rt.cache.item.policy.desc': 'The browser origins allowed for apps',
	'rt.cache.note':
		'A switch takes a moment to reach everywhere. Data cached before it stays until its earlier time runs out.',
	'rt.profiles.title': 'Runtime profiles',
	'rt.profiles.empty': 'No profiles',
	'rt.audit.title': 'Audit profiles',
	'rt.audit.desc':
		'Where audit logs go and how long they are kept. Tenants without their own use the default. Creating and editing profiles is not available in this console yet.',
	'rt.residency.title': 'Data residency profiles',
	'rt.residency.desc':
		'The jurisdiction and region where data is kept. Tenants without their own use the default. Creating and editing profiles is not available in this console yet.',
	'rt.col.profile': 'Profile',
	'rt.col.store': 'Store',
	'rt.col.archive': 'Archive',
	'rt.col.sinks': 'Forwarding',
	'rt.col.retention': 'Retention',
	'rt.col.jurisdiction': 'Jurisdiction',
	'rt.col.location': 'Region',
	'rt.col.default': 'Default',
	'rt.builtin': 'Built-in',
	'rt.custom': 'Custom',
	'rt.blocked': 'Cannot be the default',
	'rt.days': '{n} days',
	'rt.retention.events': 'Events: {value}',
	'rt.retention.pii': 'Personal data: {value}',
	'rt.jurisdiction.none': 'None',
	'rt.jurisdiction.eu': 'EU',
	'rt.jurisdiction.jp': 'Japan',
	'rt.jurisdiction.us': 'United States',
	'rt.location.auto': 'Automatic',
	'rt.location.wnam': 'Western North America',
	'rt.location.enam': 'Eastern North America',
	'rt.location.weur': 'Western Europe',
	'rt.location.eeur': 'Eastern Europe',
	'rt.location.apac': 'Asia-Pacific',
	'rt.location.oc': 'Oceania',
	'rt.regions': 'Allowed regions: {list}',
	'rt.default': 'Default',
	'rt.default.set': 'Make default',
	'rt.default.setNamed': 'Make {name} the default',
	'rt.default.confirm.title': 'Make “{name}” the default?',
	'rt.default.confirm.audit':
		'Every tenant without its own profile moves to this one’s audit log destinations and retention. You may be asked to confirm it is you.',
	'rt.default.confirm.residency':
		'Every tenant without its own profile follows this one for where its data is kept. You may be asked to confirm it is you.',
	'rt.default.changed': '“{name}” is now the default',
	'rt.default.cancelled': 'Nothing changed: the identity check was cancelled.',
	'rt.default.conflict':
		'Not changed: something else changed it first. Check the current values and try again.',
	'rt.default.missing': 'The default profile ({id}) is not in the list.'
};
