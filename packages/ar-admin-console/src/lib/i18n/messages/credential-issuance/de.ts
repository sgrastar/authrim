import type { jaCredentialIssuance } from './ja';

export const deCredentialIssuance: Record<keyof typeof jaCredentialIssuance, string> = {
	'ci.page.desc':
		'Legen Sie fest, ob Endnutzern ein Identitätsnachweis ausgestellt werden kann, welche Rollen dafür infrage kommen und welche Schlüsselspeicherung ein Wallet mindestens bieten muss. Die Ausstellung des Administrator-Nachweises bleibt unberührt.',
	'ci.noAccess':
		'Sie haben keine Berechtigung, die Einstellungen zur Nachweisausstellung anzuzeigen.',
	'ci.loadFailed': 'Die Einstellungen konnten nicht geladen werden.',
	'ci.unreadable.title': 'Die Einstellung kann nicht gelesen werden',
	'ci.unreadable.body':
		'Die gespeicherte Einstellung kann nicht gelesen werden und daher hier nicht geändert werden. Warten Sie einen Moment und versuchen Sie es erneut. Bleibt das Problem bestehen, wenden Sie sich an den Betrieb.',
	'ci.readOnly':
		'Sie dürfen diese Einstellungen nicht ändern (admin:settings:write). Sie können sie nur ansehen.',
	'ci.unset': 'Noch nicht gespeichert. Es gelten die Standardwerte: Die Ausstellung ist aus.',
	'ci.updated': 'Zuletzt geändert',

	'ci.eu.title': 'Ausstellung an Endnutzer',
	'ci.eu.desc':
		'Erlaubt einer Wallet-App, für den angemeldeten Endnutzer einen Identitätsnachweis ausstellen zu lassen.',
	'ci.eu.enable.label': 'Ausstellung an Endnutzer erlauben',
	'ci.eu.enable.desc':
		'Wenn aktiv, kann Endnutzern, die die Bedingungen erfüllen, ein Nachweis ausgestellt werden.',
	'ci.eu.roles.label': 'Rollen, die ausgestellt bekommen können',
	'ci.eu.roles.placeholder': 'Nach Rollennamen suchen',
	'ci.eu.roles.hint':
		'Leer lassen für keine Einschränkung: Alle Nutzer, die die Bedingungen erfüllen, kommen infrage. Mit gewählten Rollen nur Nutzer, die eine dieser Rollen haben.',
	'ci.eu.roles.deleted': '{id} (gelöschte Rolle)',
	'ci.eu.storage.label': 'Mindestniveau der Schlüsselspeicherung',
	'ci.eu.storage.hint':
		'Nur Wallets, die ihren Schlüssel auf diesem Niveau oder stärker speichern, werden akzeptiert. Ein niedrigeres Niveau funktioniert mit mehr Wallets.',
	'ci.storage.basic': 'Basic (niedrigstes)',
	'ci.storage.enhancedBasic': 'Enhanced-basic',
	'ci.storage.moderate': 'Moderate',
	'ci.storage.high': 'High (höchstes, Standard)',
	'ci.fapi.on.title': 'Die FAPI-Einstellung ist aktiv',
	'ci.fapi.on.body':
		'Solange die FAPI-Einstellung dieses Mandanten aktiv ist, wird die Wallet-Authentifizierung abgelehnt. Die Ausstellung an Endnutzer ist dann nicht nutzbar, auch wenn sie hier aktiviert ist. Schalten Sie die FAPI-Einstellung aus, um sie zu verwenden.',
	'ci.fapi.unknown':
		'Solange die FAPI-Einstellung des Mandanten aktiv ist, wird die Wallet-Authentifizierung abgelehnt und die Ausstellung an Endnutzer ist nicht nutzbar. Prüfen Sie die FAPI-Einstellung.',
	'ci.saved': 'Die Einstellungen wurden gespeichert.',
	'ci.err.conflict':
		'Ein anderer Administrator hat die Einstellungen zuerst geändert. Die aktuellen Einstellungen wurden neu geladen. Prüfen Sie sie und speichern Sie erneut.',
	'ci.err.invalid':
		'Die Einstellungen sind ungültig. Prüfen Sie, ob eine der Rollen gelöscht wurde.',
	'ci.err.forbidden': 'Sie haben keine Berechtigung, diese Einstellung zu ändern.',
	'ci.disable.title': 'Ausstellung an Endnutzer ausschalten?',
	'ci.disable.body':
		'Beim Ausschalten werden alle bereits von diesem Mandanten ausgestellten Endnutzer-Nachweise widerrufen. Der Widerruf läuft innerhalb weniger Minuten und kann nicht rückgängig gemacht werden.',
	'ci.disable.confirm': 'Ausschalten und speichern',

	'ci.pre.title': 'Vorab autorisierte Ausstellung',
	'ci.pre.desc':
		'Das ältere Verfahren mit Angebot und vorab autorisiertem Code. Es ist nicht HAIP.',
	'ci.pre.enable.label': 'Vorab autorisierte Ausstellung erlauben',
	'ci.pre.enable.desc':
		'Standardmäßig aus. Es ist nicht HAIP, schalten Sie es nur ein, wenn Sie es brauchen.',

	'ci.rv.title': 'Widerruf nach Wallet-Typ',
	'ci.rv.desc':
		'Widerruft alle Endnutzer-Nachweise, die an eine Wallet-App ausgestellt wurden. Nutzen Sie das, wenn in diesem Wallet ein Problem gefunden wurde.',
	'ci.rv.wallet.label': 'Wallet',
	'ci.rv.wallet.placeholder': 'Wallet wählen',
	'ci.rv.option': '{clientId} ({count} Nachweise)',
	'ci.rv.empty': 'Kein Wallet hält einen ausgestellten Nachweis.',
	'ci.rv.button': 'Alle widerrufen…',
	'ci.rv.confirm.title': 'Nachweise von {clientId} widerrufen?',
	'ci.rv.confirm.body':
		'Dies widerruft die {count} an dieses Wallet ausgestellten Nachweise. Der Widerruf läuft innerhalb weniger Minuten und kann nicht rückgängig gemacht werden.',
	'ci.rv.confirm.button': '{count} Nachweise widerrufen',
	'ci.rv.queued':
		'Der Widerruf ist vorgemerkt. Die {count} Nachweise werden von einem Job widerrufen, der etwa alle 5 Minuten läuft.',
	'ci.rv.err.expired':
		'Die Bestätigung ist abgelaufen oder das Wallet wurde nicht gefunden. Die Liste wurde aktualisiert. Prüfen Sie die aktuelle Anzahl und versuchen Sie es erneut.',
	'ci.saved.reloaded':
		'Die Einstellungen wurden gespeichert. Die aktuellen Einstellungen wurden neu geladen.',
	'ci.narrow.title': 'Berechtigten Kreis einschränken?',
	'ci.narrow.body':
		'Bei Nutzern, die nicht mehr berechtigt sind, werden die Endnutzer-Nachweise widerrufen. Der Widerruf läuft innerhalb weniger Minuten und kann nicht rückgängig gemacht werden.',
	'ci.narrow.confirm': 'Einschränken und speichern',
	'ci.pre.off.title': 'Vorab autorisierte Ausstellung ausschalten?',
	'ci.pre.off.body':
		'Nach dem Ausschalten werden bereits auf diese Weise ausgestellte Angebote und laufende Code-Einlösungen abgelehnt.',
	'ci.pre.off.confirm': 'Ausschalten und speichern',
	'ci.eu.roles.needRead':
		'Zum Auswählen von Rollen ist die Berechtigung zum Lesen von Rollen nötig (admin:roles:read). Bereits gewählte Rollen können weiterhin entfernt werden.'
};
