import type { jaTenantDiscovery } from './ja';

export const enTenantDiscovery: Record<keyof typeof jaTenantDiscovery, string> = {
	'td.page.desc':
		'How a request is mapped to a tenant, and how a visitor on the common entry finds their tenant when it cannot be.',

	'td.order.title': 'Order of resolution',
	'td.order.desc':
		'The hostname is checked against these rules from the top; the first that applies decides, and the rest are not consulted.',
	'td.order.step.ui_host.title': 'The shared sign-in hosts',
	'td.order.step.ui_host.body':
		'The addresses of the shared sign-in and tenant-finding pages name no tenant: the visitor is on the common entry.',
	'td.order.step.naked_domain.title': 'The base domain itself',
	'td.order.step.naked_domain.body':
		'Whether the bare base domain names the primary tenant is a deployment setting (NAKED_DOMAIN_AS_ISSUER). By default it is “not found”.',
	'td.order.step.subdomain.title': 'A tenant’s own address (under the base domain)',
	'td.order.step.subdomain.body':
		'The label right under the base domain is the tenant ID (acme.{base} → acme). Two or more labels are refused. Custom domains are not consulted for an address under the base domain.',
	'td.order.step.custom_domain.title': 'Custom domains',
	'td.order.step.custom_domain.body':
		'Any other hostname is matched against the custom domains registered to tenants. Only an active one counts; one still being verified, or failed, does not resolve even if it matches.',
	'td.order.where': 'Set in',
	'td.order.where.tenants': 'Tenant list',
	'td.order.then':
		'Once a tenant is known, its sign-in page opens. A visitor on the common entry finds their tenant as “Finding the tenant” below says.',
	'td.order.now': 'Now',
	'td.order.where.deployment': 'Set at deployment (not changeable from the console)',
	'td.order.where.deploymentOrSetting':
		'Set at deployment (UI_URL / ADMIN_UI_URL; not changeable from the console). Shown here is the login URL tenant info advertises, which the platform setting tenant.ui_base_url replaces if set (Admin API only; that setting changes the advertised URL, not the host the rule reserves)',
	'td.order.where.domains': 'Each tenant’s page → Custom domains (opened from the tenant list)',
	'td.order.naked.tenant': '→ names the primary tenant {tenant} (NAKED_DOMAIN_AS_ISSUER on)',
	'td.order.naked.unknown': 'whether it names the primary tenant is unknown',
	'td.order.adminHosts': 'Admin console host',
	'td.order.noTenants': 'No active tenant',
	'td.order.more': 'and {n} more',
	'td.order.then.where': 'Settings → General (what happens once the tenant is known)',

	'td.env.unknown': 'Unknown',
	'td.env.none': 'None',
	'td.env.single.title': 'This deployment has one tenant',
	'td.env.single.body':
		'Tenants have no addresses of their own, so every hostname is that one tenant and the tenant-finding page is not used. Set a base domain to run several tenants; the rules here then apply.',
	'td.env.noPreview.title': 'The environment cannot be shown',
	'td.env.noPreview.body':
		'Reading the tenant list and the custom domains needs the system administrator’s reach. The settings below follow their own permissions.',
	'td.env.loadFailed.title': 'The environment could not be read',
	'td.env.loadFailed.body':
		'The tenant or custom domain lists could not be read, so trying a hostname answers only from what was read.',
	'td.env.retry': 'Read again',

	'td.try.title': 'Try a hostname',
	'td.try.desc':
		'Enter an address people open to see which rule it meets and which tenant it becomes. Nothing is changed.',
	'td.try.label': 'Hostname or URL',
	'td.try.placeholder': 'e.g. acme.{base}',
	'td.try.placeholderNoBase': 'e.g. login.example.com',
	'td.try.hint': 'Scheme, path and port are ignored; case does not matter.',
	'td.try.empty': 'Enter a hostname to see how it would be resolved.',
	'td.try.trace': 'Rules checked',
	'td.try.step.matched': 'Decided here',
	'td.try.step.passed': 'No match, next',
	'td.try.step.skipped': 'Not consulted',
	'td.try.step.unknown': 'Cannot tell from here',
	'td.try.resultTitle': 'Result',
	'td.try.result.invalid.empty': 'Enter a hostname.',
	'td.try.result.invalid.format':
		'Not a valid hostname: letters, digits and hyphens, joined with dots.',
	'td.try.result.single_tenant': 'Tenant {tenant} (this deployment has one tenant).',
	'td.try.result.admin_ui': 'The admin console’s host: a reserved address, never a tenant.',
	'td.try.result.common_entry':
		'The common entry. No tenant is known yet; the visitor finds theirs.',
	'td.try.result.tenant.subdomain':
		'Tenant {tenant}: the label right under the base domain matches its ID.',
	'td.try.result.tenant.naked_domain':
		'Tenant {tenant}: the base domain itself is the primary tenant’s issuer.',
	'td.try.result.tenant.custom_domain':
		'Tenant {tenant}: the hostname is one of its active custom domains.',
	'td.try.result.tenant.unknownName': 'ID {id} (not in the tenant list)',
	'td.try.result.naked_domain':
		'The base domain itself. Depending on a deployment setting this is the primary tenant or “not found”; the console cannot tell.',
	'td.try.result.invalid.sub_subdomain':
		'Refused (400): an address with two or more labels under the base domain is malformed.',
	'td.try.result.not_found.unknown_tenant': 'Not found (404): there is no tenant with ID {id}.',
	'td.try.result.not_found.domain_inactive':
		'Not found (404): {host} is registered to tenant {tenant} but is not active yet (state: {status}). It resolves once active.',
	'td.try.result.not_found.no_domain':
		'Not found (404): no tenant has this hostname. Register it as a custom domain to use it.',
	'td.try.result.unknown.base_domain':
		'Cannot tell: the base domain could not be read, so no rule can be applied. Use “Read again”.',
	'td.try.result.unknown.domains':
		'Cannot tell: the custom domains could not be read, so whether this hostname is registered is unknown.',
	'td.try.tenantState': 'Tenant state: {state}',
	'td.try.tenantStateWarning':
		'The tenant is not active, so a request to this address gets “not found” (404) until it is.',
	'td.try.visitor': 'What a visitor to /login on this address meets',
	'td.try.visitor.tenant_login': 'The tenant’s own sign-in page, directly.',
	'td.try.visitor.discover_first':
		'They are sent to the shared tenant-finding page first (“Find the tenant first” is on).',
	'td.try.visitor.discover': 'The shared tenant-finding page.',
	'td.try.visitor.discover_skipped':
		'With one active tenant, tenant finding is usually skipped and that tenant’s sign-in page opens (the runtime first checks the tenant can be reached).',
	'td.try.visitor.error': 'An error; no sign-in page opens.',
	'td.try.visitor.no_login_ui': 'This deployment runs no login UI, so /login is not found (404).',
	'td.try.visitor.admin_ui':
		'The admin console’s reserved host. /login is served by the login UI only where path proxying is on; the console cannot tell.',
	'td.try.visitor.unknown': 'Depends on a deployment setting.',
	'td.try.visitor.settings_unknown': 'Unknown: the saved settings could not be read.',
	'td.try.visitorNote':
		'Answered from the platform’s settings. A tenant with “Tenant override on” may behave otherwise on its own address.',
	'td.try.behaviourUnsaved': 'Unsaved changes are not applied: the answer uses the saved settings.',

	'td.method.email_exact': 'E-mail address',
	'td.method.email_exact.desc': 'Find the tenant from the e-mail address.',
	'td.method.tenant_code': 'Tenant code',
	'td.method.tenant_code.desc': 'Name the tenant by typing its code.',
	'td.method.tenant_slug': 'Tenant slug',
	'td.method.tenant_slug.desc':
		'Name the tenant by typing its slug (the short name used in addresses).',
	'td.method.wayf': 'Pick the tenant from a list',
	'td.method.wayf.desc': 'List the active tenants by name and let the visitor choose.',
	'td.method.none': 'Turn on at least one way: with none, no one could find their tenant.',
	'td.method.emailOff':
		'E-mail is the only way on, but “How e-mail is matched” is “Not used”, so there is no way at all. Turn on another way or change the e-mail matching.',
	'td.method.manualOnly':
		'“Never decide automatically” needs the tenant code, the slug or the list. With e-mail alone no one gets on.'
};
