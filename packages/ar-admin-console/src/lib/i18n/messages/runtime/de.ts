import type { jaRuntime } from './ja';

export const deRuntime: Record<keyof typeof jaRuntime, string> = {
	'set.section.conformance': 'Konformitätstests',
	'set.section.conformance.desc':
		'Nur für OpenID-Zertifizierungsläufe. Gilt für alle Mandanten; in der Produktion ausgeschaltet lassen.',
	'set.k.feature.conformance_enabled': 'Konformitätsmodus',
	'set.k.feature.conformance_enabled.desc':
		'Aktiviert Verhalten für Zertifizierungsläufe; so erhalten etwa Apps, die die Testsuite ohne Scope registriert, die Standard-Scopes. Die Anmeldung läuft weiterhin über die Login UI.',
	'rt.unset': 'Nicht festgelegt',
	'rt.none': 'Keine',
	'rt.unavailable.title': 'In dieser Bereitstellung nicht verfügbar',
	'rt.unavailable.body': 'Die zugehörige Admin API wird hier nicht bereitgestellt.',
	'rt.cache.title': 'Cache-Modus',
	'rt.cache.desc': 'Gilt für die gesamte Bereitstellung, unabhängig vom geöffneten Mandanten.',
	'rt.cache.current': 'Aktueller Modus',
	'rt.cache.unsaved': 'Nichts festgelegt, daher gilt der Standard',
	'rt.cache.mode.fixed': 'Normal',
	'rt.cache.mode.maintenance': 'Wartung',
	'rt.cache.mode.fixed.desc':
		'Für den Produktivbetrieb. Daten bleiben länger im Cache, dadurch gibt es weniger Lesezugriffe.',
	'rt.cache.mode.maintenance.desc':
		'Für Entwicklung und Konfigurationsarbeiten. Daten werden nur kurz gehalten, sodass Änderungen schnell wirken.',
	'rt.cache.switch.fixed': 'Zum Normalmodus wechseln',
	'rt.cache.switch.maintenance': 'Zum Wartungsmodus wechseln',
	'rt.cache.confirm.fixed.title': 'Zum Normalmodus wechseln?',
	'rt.cache.confirm.fixed.body':
		'Alle Mandanten halten Daten länger im Cache; Konfigurationsänderungen wirken dadurch später.',
	'rt.cache.confirm.maintenance.title': 'Zum Wartungsmodus wechseln?',
	'rt.cache.confirm.maintenance.body':
		'Alle Mandanten halten Daten nur kurz im Cache, was mehr Lesezugriffe verursacht. Wechseln Sie danach zurück zum Normalmodus.',
	'rt.cache.changed.fixed': 'Zum Normalmodus gewechselt',
	'rt.cache.changed.maintenance': 'Zum Wartungsmodus gewechselt',
	'rt.cache.maintenance.title': 'Der Wartungsmodus ist aktiv',
	'rt.cache.maintenance.body':
		'Es gibt mehr Lesezugriffe als üblich. Wechseln Sie danach zurück zum Normalmodus.',
	'rt.cache.ttl': 'Cache-Dauer',
	'rt.cache.col.item': 'Daten',
	'rt.cache.item.discovery': 'Discovery-Dokumente',
	'rt.cache.item.discovery.desc':
		'Die Metadaten des OpenID Providers, mit denen sich Apps verbinden',
	'rt.cache.item.tenant': 'Mandantenprofile',
	'rt.cache.item.tenant.desc': 'Das grundlegende Verhalten jedes Mandanten',
	'rt.cache.item.policy': 'Web-Origins',
	'rt.cache.item.policy.desc': 'Die für Apps erlaubten Browser-Origins',
	'rt.cache.note':
		'Ein Wechsel braucht einen Moment, bis er überall wirkt. Zuvor zwischengespeicherte Daten bleiben bis zum Ablauf ihrer bisherigen Dauer erhalten.',
	'rt.profiles.title': 'Laufzeitprofile',
	'rt.profiles.empty': 'Keine Profile',
	'rt.audit.title': 'Audit-Profile',
	'rt.audit.desc':
		'Wohin Audit-Protokolle gehen und wie lange sie bleiben. Mandanten ohne eigenes Profil nutzen den Standard. Profile lassen sich in dieser Konsole noch nicht anlegen oder bearbeiten.',
	'rt.residency.title': 'Profile zur Datenresidenz',
	'rt.residency.desc':
		'Rechtsraum und Region der Datenhaltung. Mandanten ohne eigenes Profil nutzen den Standard. Profile lassen sich in dieser Konsole noch nicht anlegen oder bearbeiten.',
	'rt.col.profile': 'Profil',
	'rt.col.store': 'Speicher',
	'rt.col.archive': 'Archiv',
	'rt.col.sinks': 'Weiterleitung',
	'rt.col.retention': 'Aufbewahrung',
	'rt.col.jurisdiction': 'Rechtsraum',
	'rt.col.location': 'Region',
	'rt.col.default': 'Standard',
	'rt.builtin': 'Integriert',
	'rt.custom': 'Benutzerdefiniert',
	'rt.blocked': 'Nicht als Standard möglich',
	'rt.days': '{n} Tage',
	'rt.retention.events': 'Ereignisse: {value}',
	'rt.retention.pii': 'Personenbezogen: {value}',
	'rt.jurisdiction.none': 'Keiner',
	'rt.jurisdiction.eu': 'EU',
	'rt.jurisdiction.jp': 'Japan',
	'rt.jurisdiction.us': 'USA',
	'rt.location.auto': 'Automatisch',
	'rt.location.wnam': 'Westliches Nordamerika',
	'rt.location.enam': 'Östliches Nordamerika',
	'rt.location.weur': 'Westeuropa',
	'rt.location.eeur': 'Osteuropa',
	'rt.location.apac': 'Asien-Pazifik',
	'rt.location.oc': 'Ozeanien',
	'rt.regions': 'Erlaubte Regionen: {list}',
	'rt.default': 'Standard',
	'rt.default.set': 'Als Standard festlegen',
	'rt.default.setNamed': '{name} als Standard festlegen',
	'rt.default.confirm.title': '„{name}“ als Standard festlegen?',
	'rt.default.confirm.audit':
		'Alle Mandanten ohne eigenes Profil übernehmen Ziele und Aufbewahrung dieses Profils für Audit-Protokolle. Möglicherweise müssen Sie Ihre Identität bestätigen.',
	'rt.default.confirm.residency':
		'Für alle Mandanten ohne eigenes Profil bestimmt dieses Profil, wo ihre Daten liegen. Möglicherweise müssen Sie Ihre Identität bestätigen.',
	'rt.default.changed': '„{name}“ ist jetzt der Standard',
	'rt.default.cancelled': 'Nichts geändert: Die Identitätsprüfung wurde abgebrochen.',
	'rt.default.conflict':
		'Nicht geändert: Zwischenzeitlich gab es eine andere Änderung. Prüfen Sie die aktuellen Werte und versuchen Sie es erneut.',
	'rt.default.missing': 'Das Standardprofil ({id}) steht nicht in der Liste.'
};
