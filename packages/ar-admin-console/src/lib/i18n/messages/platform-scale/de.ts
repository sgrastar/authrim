import type { jaPlatformScale } from './ja';

export const dePlatformScale: Record<keyof typeof jaPlatformScale, string> = {
	'psc.readOnly':
		'Diese Seite ist schreibgeschützt: Ihnen fehlt die Berechtigung, diese Einstellungen zu ändern.',
	'psc.loading': 'Wird geladen',
	'psc.loadFailed': 'Konnte nicht geladen werden',
	'psc.retry': 'Erneut versuchen',
	'psc.current': 'Aktuelle Shard-Anzahl',
	'psc.unknown': 'Unbekannt',
	'psc.source.kv': 'Hier gesetzt (Konsole oder API)',
	'psc.source.env': 'Umgebungsvariable',
	'psc.source.default': 'Standardwert',
	'psc.reset': 'Gespeicherte Einstellung löschen',
	'psc.reset.title': 'Shard-Einstellung für Widerrufe löschen?',
	'psc.reset.body':
		'Löscht die gespeicherte Einstellung samt früheren Generationen; danach gilt die Umgebungsvariable, sonst der Standardwert. Für Token, die mit einer anderen Shard-Anzahl ausgestellt wurden, kann die Widerrufsprüfung bis zu ihrem Ablauf fehlschlagen.',
	'psc.code.title': 'Autorisierungscodes',
	'psc.code.about': 'Immer dieselbe Anzahl wie bei den Refresh-Token.',
	'psc.code.confirm':
		'Die Änderung greift innerhalb von etwa 10 Sekunden. In dieser Zeit ausgestellte Codes und, beim Verringern, Codes in den entfallenden Shards lassen sich möglicherweise nicht einlösen.',
	'psc.session.title': 'Sitzungen',
	'psc.session.about':
		'Der aktuelle Server verwendet diese Zahl nicht zum Platzieren von Sitzungen; darüber entscheiden die Region-Shard-Einstellungen.',
	'psc.challenge.title': 'Challenges',
	'psc.challenge.about':
		'Speicherort der kurzlebigen Daten laufender Anmeldungen und Zustimmungen.',
	'psc.challenge.confirm':
		'Die Änderung greift innerhalb von etwa 10 Sekunden. Der Shard wird aus der aktuellen Anzahl berechnet, daher werden laufende Anmeldungen und Zustimmungen möglicherweise nicht gefunden und müssen neu begonnen werden.',
	'psc.revocation.title': 'Token-Widerruf',
	'psc.revocation.about':
		'Widerrufe neuer Access-Token werden nach den Region-Shard-Einstellungen platziert; diese Zahl gilt für Token-IDs im früheren Format.',
	'psc.revocation.confirm':
		'Eine neue Generation wird angelegt. Frühere Generationen werden vermerkt, ausgestellte Token werden weiter nach ihrer Generation geprüft (es wird nur eine begrenzte Zahl aufbewahrt).',
	'psc.toast.saved': 'Skalierung gespeichert',
	'psc.toast.reset':
		'Gespeicherte Einstellung gelöscht. Die Anzeige kann etwa 10 Sekunden brauchen',
	'psc.err.forbidden': 'Sie sind dazu nicht berechtigt',
	'psc.err.paused':
		'Während der Aktualisierung sind Änderungen pausiert. Bitte später erneut versuchen',
	'psc.err.mustMatch':
		'Die Shard-Anzahl der Refresh-Token ist noch nicht wirksam (derzeit {count}). Warten Sie etwa 10 Sekunden und speichern Sie erneut.',
	'psc.err.generic': 'Die Änderung ist fehlgeschlagen',
	'psc.generation': 'Generation',
	'psc.region.title': 'Regionsverteilung (dieser Mandant)',
	'psc.region.total': 'Shards insgesamt',
	'psc.region.previous': 'Aufbewahrte frühere Generationen',
	'psc.region.updated': 'Aktualisiert',
	'psc.region.updatedBy': 'Aktualisiert von',
	'psc.region.errors': 'Die Konfiguration enthält Fehler',
	'psc.region.warnings': 'Warnungen zur Konfiguration',
	'psc.refresh.title': 'Refresh-Token (dieser Mandant)',
	'psc.refresh.previous': 'Frühere Generation {generation}',
	'psc.refresh.shards': '{count} Shards',
	'psc.refresh.stats': 'Token je Generation',
	'psc.refresh.statsFailed': 'Die Token-Zahlen konnten nicht geladen werden',
	'psc.refresh.empty': 'Keine Token zum Zählen gefunden',
	'psc.refresh.note':
		'Die Zahlen stammen aus der Hauptdatenbank des Mandanten und enthalten möglicherweise nicht alle Refresh-Token.',
	'psc.refresh.col.total': 'Gesamt',
	'psc.refresh.col.active': 'Aktiv',
	'psc.refresh.col.revoked': 'Widerrufen',
	'psc.refresh.col.expired': 'Abgelaufen',
	'psc.summary.title': 'Aktuelle Skalierung',
	'psc.logins': 'Geschätzte Anmeldungen',
	'psc.logins.value': 'Etwa {count} pro Sekunde',
	'psc.scale.title': 'Systemskalierung',
	'psc.scale.info':
		'Richten Sie die Shard-Anzahl nach der höchsten erwarteten Last. Zu wenige können bei hoher Last zu Fehlern führen, zu viele die Antworten verlangsamen. Die Schätzung beruht auf Lasttests (Dezember 2025).',
	'psc.scale.field': 'Shard-Anzahl',
	'psc.scale.step': 'Änderbar in Schritten von {count}, der Zahl der ausgewählten Regionen.',
	'psc.uneven':
		'Einige gespeicherte Shard-Anzahlen weichen von der Systemskalierung ab. Beim Speichern werden alle auf {count} gesetzt.',
	'psc.uneven.align': 'Shard-Anzahlen angleichen',
	'psc.individual.title': 'Einzelne Werte',
	'psc.confirm.title': 'Skalierung ändern?',
	'psc.confirm.effects': 'Auswirkungen',
	'psc.confirm.scope':
		'Die Einstellungen für Refresh-Token und Regionen gelten nur für diesen Mandanten, die übrigen Shard-Anzahlen für alle Mandanten.',
	'psc.change': '{from} → {to}',
	'psc.stopped.title': '„{step}“ konnte nicht gespeichert werden',
	'psc.stopped.body':
		'Die Einträge davor sind gespeichert. Erneutes Speichern oder „Shard-Anzahlen angleichen“ speichert nur den Rest.',
	'psc.toast.nothing': 'Diese Anteile ändern keine Shard-Anzahl einer Region',
	'psc.region.info':
		'Speicherort für Sitzungen, Token und Ähnliches. Richten Sie die Anteile danach, wo Ihre Benutzer sind. Ändern Sie einen Anteil, passen sich die anderen an.',
	'psc.region.share': 'Anteil für {region}',
	'psc.region.unused': 'Keine',
	'psc.region.blocked.placement': 'Daten können hier nicht direkt abgelegt werden',
	'psc.region.blocked.residency': 'Laut Einstellung zum Datenstandort nicht zulässig',
	'psc.region.without':
		'Diese Regionen erhielten keinen Shard: {regions}. Erhöhen Sie den Anteil oder die Shard-Anzahl.',
	'psc.region.confirm':
		'Eine neue Generation wird angelegt. Bestehende Daten behalten ihren Ort, bis sie ablaufen.',
	'psc.refresh.about': 'Immer dieselbe Anzahl wie bei den Autorisierungscodes.',
	'psc.refresh.confirm':
		'Eine neue Refresh-Token-Generation wird angelegt. Bis zu fünf frühere Generationen werden aufbewahrt.',
	'psc.map.label': 'Weltkarte der Regionen. Daten liegen in: {regions}',
	'psc.map.places': 'Datenstandorte. {places}',
	'psc.map.chosen': 'Gewählte Region',
	'psc.map.place': 'Datenstandort',
	'psc.region.name.apac': 'Asien-Pazifik',
	'psc.region.name.enam': 'Östliches Nordamerika',
	'psc.region.name.wnam': 'Westliches Nordamerika',
	'psc.region.name.weur': 'Westeuropa',
	'psc.region.name.eeur': 'Osteuropa',
	'psc.region.name.oc': 'Ozeanien',
	'psc.region.name.afr': 'Afrika',
	'psc.region.name.me': 'Naher Osten'
};
