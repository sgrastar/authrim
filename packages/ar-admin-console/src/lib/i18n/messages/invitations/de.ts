import type { jaInvitations } from './ja';

export const deInvitations: Record<keyof typeof jaInvitations, string> = {
	'inv.create': 'Einladung erstellen',
	'inv.desc':
		'Links, über die sich Personen als Endbenutzer dieses Mandanten registrieren. Einladungen für Administratoren sind nicht enthalten.',
	'inv.cut': 'Angezeigt werden nur die neuesten 100.',
	'inv.noMatch': 'Keine Einladungen in diesem Status',
	'inv.filter.all': 'Alle',
	'inv.cancel.body':
		'Der Einladungslink funktioniert dann nicht mehr und die Einladung verschwindet aus der Liste. Dies kann nicht rückgängig gemacht werden.',
	'inv.new.title': 'Registrierungseinladung erstellen',
	'inv.new.submit': 'Erstellen',
	'inv.new.email': 'E-Mail-Adresse (optional)',
	'inv.new.emailHint':
		'An diese Adresse wird eine Einladung gesendet. Bleibt das Feld leer, kann jeder mit dem Link ihn nutzen.',
	'inv.new.emailOff':
		'Von Administratoren ausgelöste E-Mails sind in dieser Umgebung deaktiviert, daher wird nur ein Link erstellt.',
	'inv.new.emailInvalid': 'Prüfen Sie das Format der E-Mail-Adresse.',
	'inv.new.role': 'Rolle (optional)',
	'inv.new.noRole': 'Keine',
	'inv.new.roleHint': 'Wird dem registrierten Konto zugewiesen.',
	'inv.new.group': 'Gruppe (optional)',
	'inv.new.expires': 'Gültig für',
	'inv.new.days': 'Tage: {days}',
	'inv.new.unlimited': 'Unbegrenzt nutzbar',
	'inv.new.unlimitedBody': 'Bis zum Ablauf beliebig oft nutzbar.',
	'inv.new.uses': 'Anzahl der Nutzungen',
	'inv.new.usesInvalid': 'Geben Sie eine ganze Zahl von 1 bis 1000 ein.',
	'inv.done.title': 'Einladung erstellt',
	'inv.done.once': 'Dieser Link wird nur jetzt angezeigt. Kopieren Sie ihn vor dem Schließen.',
	'inv.done.copy': 'Einladungslink',
	'inv.done.mailed': 'Die Einladung wird an {email} gesendet.',
	'inv.done.notMailed':
		'Die Einladung konnte nicht an {email} gesendet werden. Geben Sie den Link selbst weiter.',
	'inv.error.cancelled': 'Nichts wurde erstellt: Die Identitätsprüfung wurde abgebrochen.',
	'inv.error.mailOff':
		'Von Administratoren ausgelöste E-Mails sind deaktiviert. Lassen Sie die Adresse leer.',
	'inv.error.role': 'Diese Rolle kann nicht per Einladung vergeben werden. Wählen Sie eine andere.',
	'inv.error.group': 'Diese Gruppe ist nicht aktiv. Wählen Sie eine andere.',
	'inv.error.forbidden': 'Sie dürfen diese Rolle oder Gruppe nicht vergeben.',
	'inv.error.invalid': 'Prüfen Sie Ihre Eingaben.',
	'inv.error.generic':
		'Die Einladung konnte nicht erstellt werden. Prüfen Sie die Liste und versuchen Sie es erneut.'
};
