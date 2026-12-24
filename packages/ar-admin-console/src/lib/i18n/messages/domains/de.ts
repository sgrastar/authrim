import type { jaDomains } from './ja';

export const deDomains: Record<keyof typeof jaDomains, string> = {
	'set.page.domains': 'Eigene Domains',
	'set.section.domainsOrigins': 'Akzeptierte Domains und Ursprünge',
	'set.section.domainsOrigins.desc': 'Die Hostnamen, unter denen dieser Mandant Anfragen annimmt.',
	'set.section.domainsOrigins.advanced':
		'Aussteller-Kennungen, Browser-Ursprünge und Weitergabe an die Service-App',
	'set.k.tenant.allowed_domains': 'Akzeptierte Hostnamen',
	'set.k.tenant.allowed_domains.desc':
		'Exakte Hostnamen, durch Kommas getrennt. Bleibt das Feld leer, wird nur der Hostname des Ausstellers (iss) akzeptiert.',
	'set.k.tenant.allowed_identifiers': 'Akzeptierte Aussteller- und Prüfer-Kennungen',
	'set.k.tenant.allowed_identifiers.desc':
		'Exakte Kennungen, durch Kommas getrennt. Bleibt das Feld leer, werden nur die Kennungen des Ausstellers dieses Mandanten akzeptiert.',
	'set.k.tenant.allowed_origins': 'Erlaubte Browser-Ursprünge (CORS)',
	'set.k.tenant.allowed_origins.desc':
		'Ursprünge, die die Direct Auth API aufrufen dürfen, durch Kommas getrennt. Platzhalter sind möglich (z. B. https://*.pages.dev). Bleibt das Feld leer, ist der Ursprung des Ausstellers erlaubt.',
	'set.k.service-site.fallback_enabled': 'Andere Pfade an die Service-App weitergeben',
	'set.k.service-site.fallback_enabled.desc':
		'Anfragen an Pfade, die Authrim nicht verwendet, gehen an den Worker der Service-App, der als SERVICE_SITE mit dem Router verbunden ist.',
	'dom.addresses': 'Hostnamen',
	'dom.all.title': 'Hostnamen und Mandanten',
	'dom.all.desc':
		'Welcher Hostname zu welchem Mandanten führt. Eine Primärdomain ist der Aussteller (iss) der Tokens, die dieser Mandant ausstellt.',
	'dom.all.emptyBody': 'Alle Mandanten laufen unter ihrer Standardadresse.',
	'dom.col.tenant': 'Mandant',
	'dom.f.tenantPlaceholder': 'Mandant wählen',
	'dom.f.tenantRequired': 'Wählen Sie einen Mandanten',
	'dom.unavailable': 'Diese Umgebung bietet keine mandantenübergreifende Domainliste an'
};
