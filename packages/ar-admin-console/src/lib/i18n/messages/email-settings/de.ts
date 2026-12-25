import type { jaEmailSettings } from './ja';

export const deEmailSettings: Record<keyof typeof jaEmailSettings, string> = {
	'es.configured': 'Eingerichtet',
	'es.source.kv': 'Verwendet gespeicherte Einstellungen',
	'es.source.env': 'Verwendet Umgebungsvariablen',
	'es.source.default': 'Verwendet Standardwerte',
	'es.from': 'Absender: {address}',
	'es.from.none': 'Keine Absenderadresse festgelegt',
	'es.providerSettings': 'Einstellungen für {name}',
	'es.deliveries': 'Zustellprotokoll',
	'es.failed': 'Die E-Mail-Einstellungen konnten nicht geladen werden',
	'es.capabilityOff':
		'Die Plattform hat die E-Mail-Anbieter-Einstellungen für Mandanten deaktiviert. Sie können hier nicht geändert werden.',
	'es.pluginsFailed':
		'Die Plugin-Liste konnte nicht geladen werden. Nicht verwendbare Anbieter werden daher nicht angezeigt.',
	'es.order.title': 'Versandreihenfolge',
	'es.order.info':
		'E-Mails werden mit dem ersten Anbieter gesendet; schlägt das fehl, folgt der nächste.',
	'es.order.none': 'Noch kein Anbieter verwendbar',
	'es.order.noneBody':
		'Aktivieren Sie einen E-Mail-Anbieter und füllen Sie auf seiner Plugin-Seite die Pflichtfelder aus.',
	'es.order.empty':
		'Kein Anbieter ausgewählt. E-Mails werden möglicherweise erst gesendet, wenn Sie einen hinzufügen und speichern.',
	'es.unused.title': 'Nicht verwendet',
	'es.unavailable.title': 'Noch nicht verwendbar',
	'es.reason.off': 'Deaktiviert',
	'es.reason.missing': 'Einstellungen fehlen',
	'es.reason.other': 'Derzeit nicht verfügbar',
	'es.missing': 'Fehlt: {fields}',
	'es.up': '{name} nach oben',
	'es.down': '{name} nach unten',
	'es.remove': '{name} nicht mehr verwenden',
	'es.add': 'Hinzufügen',
	'es.add.named': '{name} hinzufügen',
	'es.moved': '{name} an Position {position} verschoben',
	'es.added': '{name} an Position {position} hinzugefügt',
	'es.removed': '{name} aus der Reihenfolge entfernt',
	'es.toast.saved': 'E-Mail-Einstellungen gespeichert',
	'es.error.capabilityOff':
		'Nicht gespeichert: Die Plattform hat diese Einstellungen für Mandanten deaktiviert.',
	'es.error.forbidden': 'Nicht gespeichert: Sie dürfen diese Einstellungen nicht ändern.',
	'es.error.invalidProvider':
		'Nicht gespeichert: Ein gewählter Anbieter ist nicht mehr verwendbar. Laden Sie die Seite neu.',
	'es.error.generic':
		'Das Speichern konnte nicht bestätigt werden. Laden Sie die Seite neu und prüfen Sie die aktuellen Einstellungen.'
};
