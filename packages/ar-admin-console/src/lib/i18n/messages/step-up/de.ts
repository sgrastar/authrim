/** The dialog that asks before a step-up. Spread into `../de.ts`. */
export const deStepUp = {
	'stepUp.register': 'Registrierung öffnen',
	'stepUp.second_factor_missing.title': 'Zuerst einen zweiten Faktor registrieren',
	'stepUp.second_factor_missing.body':
		'Für diesen Vorgang ist kein zulässiger zweiter Faktor registriert. Registrieren Sie in den Sicherheitseinstellungen Ihres Profils einen Sicherheitsschlüssel, Keyring oder eine zugelassene Authenticator-App. Die Registrierung öffnet sich in einem neuen Tab. Kehren Sie danach zurück und versuchen Sie den Vorgang erneut.',
	'stepUp.second_factor_unavailable.title':
		'Registrierung des zweiten Faktors konnte nicht geprüft werden',
	'stepUp.second_factor_unavailable.body':
		'Die zusätzliche Bestätigung wurde nicht gestartet, da die Registrierung nicht geprüft werden konnte. Versuchen Sie den Vorgang später erneut.',
	'stepUp.title': 'Zusätzliche Bestätigung',
	'stepUp.factor.passkey': 'eine Passkey-Bestätigung',
	'stepUp.factor.second_factor':
		'eine Bestätigung mit dem zweiten Faktor (Sicherheitsschlüssel, Keyring oder Authenticator-App)',
	'stepUp.factorJoin': ' und ',
	'stepUp.confirm': 'Bestätigen',
	'stepUp.level.L1': 'eine Identitätsprüfung',
	'stepUp.level.L2': 'eine starke Identitätsprüfung',
	'stepUp.level.L3': 'eine Zwei-Personen-Freigabe',
	'stepUp.body': 'Für diesen Vorgang ist {level} nötig. Erforderlich: {factors}. Fortfahren?',
	'stepUp.body.approvalNext':
		'Für diesen Vorgang ist {level} nötig. Erforderlich: {factors}. Danach wird ein anderer Administrator um Freigabe gebeten. Fortfahren?',
	'stepUp.body.approved':
		'Ein anderer Administrator hat diesen Vorgang freigegeben. Zum Ausführen erforderlich: {factors}. Fortfahren?',
	'stepUp.approval.ask.title': 'Freigabe anfragen',
	'stepUp.approval.ask.body':
		'Dieser Vorgang braucht eine Zwei-Personen-Freigabe. Er kann erst ausgeführt werden, wenn ein anderer Administrator ihn freigegeben hat.',
	'stepUp.approval.ask.submit': 'Anfrage senden',
	'stepUp.approval.note': 'Notiz für die freigebende Person (optional)',
	'stepUp.approval.note.hint': 'Warum Sie das tun, zum Nachlesen für die freigebende Person.',
	'stepUp.approval.operation': 'Vorgang',
	'stepUp.approval.expires': 'Anfrage läuft ab',
	'stepUp.approval.decidedBy': 'Entschieden von',
	'stepUp.approval.waiting.title': 'Warten auf die Freigabe',
	'stepUp.approval.waiting.body':
		'Sie können schließen und später zurückkommen. Führen Sie denselben Vorgang erneut aus, um den Stand zu sehen.',
	'stepUp.approval.waiting.body.keepOpen':
		'Lassen Sie dieses Fenster geöffnet, bis die Anfrage freigegeben ist. Wenn Sie es schließen, müssen Sie erneut anfragen.',
	'stepUp.approval.waiting.leave': 'Schließen und später zurückkommen',
	'stepUp.approval.withdraw': 'Anfrage zurückziehen',
	'stepUp.approval.withdrawFailed': 'Die Anfrage konnte nicht zurückgezogen werden.',
	'stepUp.approval.unread':
		'Der aktuelle Stand konnte nicht abgerufen werden. Neuer Versuch läuft.',
	'stepUp.approval.continue': 'Fortfahren',
	'stepUp.approval.denied.title': 'Die Anfrage wurde abgelehnt',
	'stepUp.approval.denied.body': 'Der Vorgang wurde nicht ausgeführt.',
	'stepUp.approval.expired.title': 'Die Anfrage ist abgelaufen',
	'stepUp.approval.expired.body':
		'Niemand hat rechtzeitig freigegeben. Führen Sie den Vorgang erneut aus, um neu anzufragen.',
	'stepUp.approval.cancelled.title': 'Die Anfrage wurde zurückgezogen',
	'stepUp.approval.cancelled.body': 'Der Vorgang wurde nicht ausgeführt.',
	'stepUp.approval.used.title': 'Diese Freigabe wurde schon verwendet',
	'stepUp.approval.used.body':
		'Eine Freigabe gilt nur einmal. Um den Vorgang erneut auszuführen, fragen Sie neu an.',
	'stepUp.approval.stale.title': 'Die Freigabe kann nicht mehr verwendet werden',
	'stepUp.approval.stale.body':
		'Die freigebende Person darf das nicht mehr freigeben, daher wurde die Anfrage zurückgezogen. Führen Sie den Vorgang erneut aus, um neu anzufragen.',
	'stepUp.approval.limit.title': 'Zu viele offene Anfragen',
	'stepUp.approval.limit.body':
		'Sie haben die höchste Zahl offener Anfragen erreicht. Ziehen Sie eine zurück oder warten Sie auf eine Entscheidung.',
	'stepUp.approval.not_needed.title': 'Jetzt ist keine Freigabe nötig',
	'stepUp.approval.not_needed.body':
		'Die Zwei-Personen-Freigabe gilt im Moment nicht. Der Vorgang wird nur mit Ihrer eigenen Prüfung fortgesetzt.',
	'stepUp.op.client.trust.activate': 'Vertrauen für eine Anwendung aktivieren',
	'stepUp.op.tenant.backup.export': 'Mandantensicherung erstellen',
	'stepUp.op.admin.account.suspend': 'Administrator sperren',
	'stepUp.op.admin.account.delete': 'Administrator löschen',
	'stepUp.op.admin.role.grant': 'Einem Administrator eine Rolle geben',
	'stepUp.op.admin.role.revoke': 'Einem Administrator eine Rolle entziehen',
	'stepUp.op.admin.role.update': 'Administratorrolle einschränken oder löschen',
	'stepUp.op.admin.role_assignment.shorten':
		'Rolle eines Administrators verkürzen oder einschränken',
	'stepUp.op.admin.email.update': 'E-Mail-Adresse eines Administrators ändern',
	'stepUp.op.admin_step_up.approval.decide': 'Vorgang eines anderen Administrators freigeben'
};
