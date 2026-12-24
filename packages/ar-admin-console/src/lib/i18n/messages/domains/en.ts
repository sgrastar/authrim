import type { jaDomains } from './ja';

export const enDomains: Record<keyof typeof jaDomains, string> = {
	'set.page.domains': 'Custom domains',
	'set.section.domainsOrigins': 'Accepted domains and origins',
	'set.section.domainsOrigins.desc': 'The hostnames this tenant accepts requests on.',
	'set.section.domainsOrigins.advanced':
		'Issuer identifiers, browser origins and hand-over to the service app',
	'set.k.tenant.allowed_domains': 'Accepted hostnames',
	'set.k.tenant.allowed_domains.desc':
		'Exact hostnames, separated by commas. Left empty, only the hostname of the issuer (iss) is accepted.',
	'set.k.tenant.allowed_identifiers': 'Accepted issuer and verifier identifiers',
	'set.k.tenant.allowed_identifiers.desc':
		'Exact identifiers, separated by commas. Left empty, only the identifiers of this tenant’s issuer are accepted.',
	'set.k.tenant.allowed_origins': 'Allowed browser origins (CORS)',
	'set.k.tenant.allowed_origins.desc':
		'Origins that may call the Direct Auth API, separated by commas. Wildcards work (e.g. https://*.pages.dev). Left empty, the issuer’s origin is allowed.',
	'set.k.service-site.fallback_enabled': 'Hand other paths to the service app',
	'set.k.service-site.fallback_enabled.desc':
		'Requests for paths Authrim does not use go to the service app Worker attached to the router as SERVICE_SITE.',
	'dom.addresses': 'Hostnames',
	'dom.all.title': 'Hostnames and tenants',
	'dom.all.desc':
		'Which hostname goes to which tenant. A primary domain is the issuer (iss) of the tokens that tenant issues.',
	'dom.all.emptyBody': 'Every tenant runs on its default address.',
	'dom.col.tenant': 'Tenant',
	'dom.f.tenantPlaceholder': 'Choose a tenant',
	'dom.f.tenantRequired': 'Choose a tenant',
	'dom.unavailable': 'This environment does not offer the list of domains across tenants'
};
