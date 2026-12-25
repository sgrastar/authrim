import type { jaPlatformScale } from './ja';

export const dePlatformScale: Record<keyof typeof jaPlatformScale, string> = {
	'psc.readOnly':
		'Diese Seite ist schreibgeschützt: Ihnen fehlt die Berechtigung, diese Einstellungen zu ändern.',
	'psc.loading': 'Wird geladen',
	'psc.loadFailed': 'Konnte nicht geladen werden',
	'psc.retry': 'Erneut versuchen',
	'psc.current': 'Aktuelle Shard-Anzahl',
	'psc.unknown': 'Unbekannt',
	'psc.source': 'Herkunft des Werts',
	'psc.source.kv': 'Hier gesetzt (Konsole oder API)',
	'psc.source.env': 'Umgebungsvariable',
	'psc.source.default': 'Standardwert',
	'psc.field': 'Shard-Anzahl für {name}',
	'psc.save': 'Speichern',
	'psc.save.title': 'Shard-Anzahl für {name} auf {count} ändern?',
	'psc.reset': 'Gespeicherte Einstellung löschen',
	'psc.reset.title': 'Shard-Einstellung für Widerrufe löschen?',
	'psc.reset.body':
		'Löscht die gespeicherte Einstellung samt früheren Generationen; danach gilt die Umgebungsvariable, sonst der Standardwert. Für Token, die mit einer anderen Shard-Anzahl ausgestellt wurden, kann die Widerrufsprüfung bis zu ihrem Ablauf fehlschlagen.',
	'psc.code.title': 'Autorisierungscodes',
	'psc.code.about': 'Speichern lässt sich nur dieselbe Anzahl wie beim Refresh-Token-Sharding.',
	'psc.code.confirm':
		'Die Änderung greift innerhalb von etwa 10 Sekunden. In dieser Zeit ausgestellte Codes und, beim Verringern, Codes in den entfallenden Shards lassen sich möglicherweise nicht einlösen.',
	'psc.session.title': 'Sitzungen',
	'psc.session.about':
		'Der aktuelle Server verwendet diese Zahl nicht zum Platzieren von Sitzungen; darüber entscheiden die Region-Shard-Einstellungen.',
	'psc.session.confirm':
		'Der Wert wird gespeichert, der aktuelle Server platziert Sitzungen aber nicht danach: Weder bestehende noch neue Sitzungen ändern sich.',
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
	'psc.toast.saved': 'Shard-Anzahl für {name} gespeichert',
	'psc.toast.reset':
		'Gespeicherte Einstellung gelöscht. Die Anzeige kann etwa 10 Sekunden brauchen',
	'psc.err.forbidden': 'Sie sind dazu nicht berechtigt',
	'psc.err.paused':
		'Während der Aktualisierung sind Änderungen pausiert. Bitte später erneut versuchen',
	'psc.err.mustMatch': 'Verwenden Sie dieselbe Zahl wie beim Refresh-Token-Sharding ({count})',
	'psc.err.generic': 'Die Änderung ist fehlgeschlagen',
	'psc.generation': 'Generation',
	'psc.region.title': 'Region-Shards (dieser Mandant, nur lesen)',
	'psc.region.total': 'Shards insgesamt',
	'psc.region.previous': 'Aufbewahrte frühere Generationen',
	'psc.region.updated': 'Aktualisiert',
	'psc.region.updatedBy': 'Aktualisiert von',
	'psc.region.errors': 'Die Konfiguration enthält Fehler',
	'psc.region.warnings': 'Warnungen zur Konfiguration',
	'psc.region.col.region': 'Region',
	'psc.region.col.range': 'Shard-Nummern',
	'psc.region.col.shards': 'Shards',
	'psc.region.col.share': 'Anteil',
	'psc.refresh.title': 'Refresh-Token (dieser Mandant, nur lesen)',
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
	'psc.refresh.col.expired': 'Abgelaufen'
};
