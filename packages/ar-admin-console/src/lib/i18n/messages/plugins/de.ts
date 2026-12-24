import type { jaPlugins } from './ja';

export const dePlugins: Record<keyof typeof jaPlugins, string> = {
	'pl.list.title': 'Verfügbare Plugins',
	'pl.list.info':
		'Die eingebauten Plugins und die externen, die der Betreiber der Plattform freigegeben hat. Hier lassen sich keine Plugins hinzufügen oder freigeben.',
	'pl.list.failed': 'Die Plugins konnten nicht geladen werden',
	'pl.list.empty': 'Keine Plugins verfügbar',
	'pl.open': '{name} öffnen',
	'pl.col.plugin': 'Plugin',
	'pl.col.kind': 'Art',
	'pl.col.provides': 'Funktion',
	'pl.col.state': 'Status',
	'pl.kind.builtin': 'Eingebaut',
	'pl.kind.external': 'Extern',
	'pl.cap.notifier.email': 'E-Mail-Versand',
	'pl.cap.notifier.sms': 'SMS-Versand',
	'pl.cap.notifier.push': 'Push-Benachrichtigungen',
	'pl.cap.human': 'Bot-Schutz',
	'pl.state.on': 'Ein',
	'pl.state.off': 'Aus',
	'pl.state.needsConfig': 'Konfiguration nötig',
	'pl.state.preparing': 'Wird vorbereitet',
	'pl.state.blocked': 'Vorbereitung angehalten',
	'pl.state.notAllowed': 'Ausführung nicht erlaubt',
	'pl.stability.beta': 'Beta',
	'pl.stability.alpha': 'Alpha',
	'pl.stability.deprecated': 'Veraltet',
	'pl.health.healthy': 'In Ordnung',
	'pl.health.degraded': 'Eingeschränkt',
	'pl.health.unhealthy': 'Gestört',
	'pl.health.none': 'Nicht gemeldet',
	'pl.external.title': 'Externe Plugins',
	'pl.external.off':
		'Die Plattformadministration hat externe Plugins für Mandanten abgeschaltet. Sie lassen sich weder konfigurieren noch einschalten.',
	'pl.external.desc':
		'Ein außerhalb von Authrim entwickeltes Plugin, dessen Code der Betreiber der Plattform freigegeben hat.',
	'pl.desc.notifier-cloudflare': 'Versendet E-Mails über Cloudflare Email Service.',
	'pl.desc.notifier-resend': 'Versendet E-Mails über Resend.',
	'pl.desc.notifier-console':
		'Schreibt Benachrichtigungen ins Protokoll, statt sie zu senden. Für Entwicklung und Tests, nicht für den Produktivbetrieb.',
	'pl.desc.human-verification-cloudflare-turnstile':
		'Prüft mit Cloudflare Turnstile, ob ein Mensch handelt.',
	'pl.desc.human-verification-hcaptcha': 'Prüft mit hCaptcha, ob ein Mensch handelt.',
	'pl.desc.human-verification-google-recaptcha':
		'Prüft mit Google reCAPTCHA, ob ein Mensch handelt.',
	'pl.back': 'Plugins',
	'pl.notFound': 'Dieses Plugin wurde nicht gefunden',
	'pl.failed': 'Das Plugin konnte nicht geladen werden',
	'pl.thirdParty':
		'Dieses Plugin stammt nicht von Authrim. Prüfen Sie vor dem Einschalten, von wem es kommt und worauf es zugreifen kann.',
	'pl.status.title': 'Nutzung',
	'pl.status.use': 'In diesem Mandanten verwenden',
	'pl.status.toggle': '{name} in diesem Mandanten verwenden',
	'pl.status.email':
		'Solange es eingeschaltet ist, kann es E-Mails dieses Mandanten versenden. Der Schalter wirkt sofort.',
	'pl.status.console':
		'Solange es eingeschaltet ist, kann es Benachrichtigungen ins Protokoll schreiben. Der Schalter wirkt sofort.',
	'pl.status.human':
		'Solange es eingeschaltet ist, kann es als Bot-Schutz dieses Mandanten gewählt werden. Der Schalter wirkt sofort.',
	'pl.status.external':
		'Solange es eingeschaltet ist, läuft sein freigegebener Code für diesen Mandanten. Der Schalter wirkt sofort.',
	'pl.status.other': 'Der Schalter wirkt sofort.',
	'pl.status.emailOff':
		'Die Plattformadministration legt fest, wie E-Mails versendet werden. Das Plugin lässt sich hier weder konfigurieren noch einschalten.',
	'pl.status.notAllowed':
		'Es läuft nicht, weil dieser Mandant die Ausführung externer Plugins nicht erlaubt.',
	'pl.status.toSetting': 'In der Plugin-Liste ändern',
	'pl.status.missing': 'Zuerst werden diese Einstellungen benötigt: {fields}',
	'pl.status.preparing': 'Der Speicher wird vorbereitet. Danach schaltet es sich von selbst ein.',
	'pl.status.cleanup':
		'Der bisherige Speicher wird entfernt. Bis dahin lässt es sich nicht einschalten.',
	'pl.status.blocked':
		'Die Arbeiten am Speicher sind stehen geblieben. Wenden Sie sich an den Betreiber der Plattform.',
	'pl.on.title': '{name} einschalten?',
	'pl.on.body':
		'Code, der außerhalb von Authrim entwickelt wurde, läuft dann für diesen Mandanten. Er kann den Speicher und die Zugangsdaten unter „Worauf es zugreifen kann“ nutzen.',
	'pl.on.action': 'Einschalten',
	'pl.on.changed':
		'Die Freigabe dieses Plugins wurde geändert, deshalb wurde es nicht eingeschaltet. Die Seite zeigt jetzt die aktuelle Freigabe. Prüfen Sie sie und schalten Sie das Plugin dann erneut ein.',
	'pl.off.title': '{name} ausschalten?',
	'pl.off.action': 'Ausschalten',
	'pl.off.email':
		'E-Mails dieses Mandanten werden nicht mehr mit diesem Plugin versendet, und es verschwindet aus der Reihenfolge der E-Mail-Anbieter. Ohne anderen Anbieter kommen etwa Bestätigungscodes nicht mehr an. Beim erneuten Einschalten kehrt es nicht in die Reihenfolge zurück.',
	'pl.off.console': 'Benachrichtigungen werden nicht mehr ins Protokoll geschrieben.',
	'pl.off.human':
		'Es steht für den Bot-Schutz dieses Mandanten nicht mehr zur Verfügung. Solange die Anmeldung oder eine andere Stelle es nutzt, lässt es sich nicht ausschalten.',
	'pl.off.external':
		'Sein Code läuft für diesen Mandanten nicht mehr, und seine Funktionen fallen weg. Konfiguration und gespeicherte Daten bleiben erhalten.',
	'pl.off.other':
		'Die Funktionen dieses Plugins fallen für diesen Mandanten weg. Die Konfiguration bleibt erhalten.',
	'pl.about.title': 'Über das Plugin',
	'pl.about.description': 'Beschreibung',
	'pl.about.id': 'ID',
	'pl.about.version': 'Version',
	'pl.about.author': 'Anbieter',
	'pl.about.docs': 'Dokumentation',
	'pl.about.health': 'Zustand',
	'pl.access.title': 'Worauf es zugreifen kann',
	'pl.access.desc': 'Vom Betreiber der Plattform freigegeben.',
	'pl.access.provides': 'Funktionen',
	'pl.access.storage': 'Speicher',
	'pl.access.credentials': 'Zugangsdaten',
	'pl.access.none': 'Keine',
	'pl.access.optional': 'Optional',
	'pl.resource.d1': 'Datenbank (D1)',
	'pl.resource.kv_namespace': 'Schlüssel-Wert-Speicher (KV)',
	'pl.resource.r2_bucket': 'Dateispeicher (R2)',
	'pl.resource.access.read_only': 'Nur lesen',
	'pl.resource.access.read_write': 'Lesen und schreiben',
	'pl.config.title': 'Konfiguration',
	'pl.config.none': 'Dieses Plugin hat keine Einstellungen.',
	'pl.config.inherited':
		'Es gilt die Konfiguration der Plattform. Beim Speichern werden alle aktuellen Werte für diesen Mandanten übernommen, auch die unveränderten.',
	'pl.config.own':
		'Es gilt die eigene Konfiguration dieses Mandanten. Änderungen an der Plattform wirken sich nicht aus.',
	'pl.config.external':
		'Zugangsdaten werden immer gemeinsam ersetzt. Um einen Wert zu ändern, geben Sie alle gesetzten Zugangsdaten erneut ein.',
	'pl.config.unsupported': 'Diese Einstellung lässt sich hier nicht ändern.',
	'pl.reset.action': 'Konfiguration der Plattform verwenden',
	'pl.reset.title': 'Für {name} die Konfiguration der Plattform verwenden?',
	'pl.reset.body':
		'Die Konfiguration dieses Mandanten wird samt gespeicherter Schlüssel gelöscht und lässt sich nicht wiederherstellen. Hat die Plattform keine, funktioniert das Plugin nicht mehr.',
	'pl.changedElsewhere':
		'Die Konfiguration wurde nach dem Öffnen an anderer Stelle geändert. Es wurde nichts gespeichert. Beim Neuladen gehen Ihre Eingaben verloren.',
	'pl.reload': 'Neu laden',
	'pl.toast.on': '{name} ist eingeschaltet',
	'pl.toast.off': '{name} ist ausgeschaltet',
	'pl.toast.preparing': 'Vorbereitung von {name} gestartet',
	'pl.toast.saved': 'Konfiguration von {name} gespeichert',
	'pl.toast.reset': '{name} verwendet wieder die Konfiguration der Plattform',
	'pl.problem.required': 'Geben Sie einen Wert ein',
	'pl.problem.reenter': 'Bereits gesetzt. Zum Beibehalten erneut eingeben',
	'pl.problem.blank': 'Nur Leerzeichen sind kein gültiger Wert',
	'pl.problem.email': 'Geben Sie eine E-Mail-Adresse ein',
	'pl.problem.url': 'Geben Sie eine URL ein',
	'pl.problem.tooShort': 'Geben Sie mindestens {min} Zeichen ein',
	'pl.problem.cannotClear': 'Diese Einstellung lässt sich nicht einzeln leeren',
	'pl.error.generic': 'Die Änderung ist fehlgeschlagen. Versuchen Sie es erneut.',
	'pl.error.cancelled': 'Die Identitätsprüfung wurde abgebrochen. Es wurde nichts geändert.',
	'pl.error.capabilityOff': 'Die Plattformadministration hat dies für Mandanten abgeschaltet.',
	'pl.error.notAllowed':
		'Dieser Mandant erlaubt die Ausführung externer Plugins nicht. Erlauben Sie sie in der Einstellung unter der Plugin-Liste.',
	'pl.error.inUse':
		'Es lässt sich nicht ausschalten, solange diese Einstellungen es nutzen: {settings}',
	'pl.error.inUseUnnamed': 'Es lässt sich nicht ausschalten, solange der Bot-Schutz es nutzt.',
	'pl.error.invalid': 'Das Plugin nimmt diese Konfiguration nicht an. Prüfen Sie die Werte.',
	'pl.error.forbidden': 'Sie haben dafür keine Berechtigung.',
	'pl.error.gone': 'Dieses Plugin ist nicht mehr verfügbar.',
	'pl.error.unavailable':
		'Das ist gerade nicht möglich. Warten Sie einen Moment und versuchen Sie es erneut.',
	'pl.field.siteKey': 'Website-Schlüssel',
	'pl.field.secretKey': 'Geheimer Schlüssel',
	'pl.field.expectedHostname': 'Erwarteter Hostname',
	'pl.field.expectedHostname.info':
		'Wenn gesetzt, werden Prüfungen auf einem anderen Hostnamen abgelehnt.',
	'pl.field.widgetMode': 'Darstellung',
	'pl.field.scoreThreshold': 'Niedrigster als menschlich akzeptierter Wert',
	'pl.field.scoreThreshold.info':
		'Nur bei der Bewertung mit Punktzahl. Von 0 bis 1, höher ist strenger.',
	'pl.field.timeoutMs': 'Wartezeit auf eine Antwort',
	'pl.field.apiKey': 'API-Schlüssel',
	'pl.field.apiEndpoint': 'API-URL',
	'pl.field.defaultFrom': 'Absenderadresse',
	'pl.field.fromName': 'Absendername',
	'pl.field.replyTo': 'Antwortadresse',
	'pl.field.maxRecipientsPerRequest': 'Empfänger pro Anfrage',
	'pl.field.sandboxMode': 'Sandbox-Modus',
	'pl.field.prefix': 'Präfix im Protokoll',
	'pl.field.includeTimestamp': 'Zeitpunkt angeben',
	'pl.field.logLevel': 'Protokollstufe',
	'pl.field.prettyPrint': 'JSON formatieren',
	'pl.field.simulateDelayMs': 'Simulierte Verzögerung',
	'pl.field.simulateFailureRate': 'Simulierte Fehlerrate',
	'pl.field.simulateFailureRate.info': 'Von 0 bis 1; bei 0,5 schlägt die Hälfte fehl.',
	'pl.choice.checkbox': 'Kontrollkästchen',
	'pl.choice.invisible': 'Unsichtbar',
	'pl.choice.score': 'Punktzahl'
};
