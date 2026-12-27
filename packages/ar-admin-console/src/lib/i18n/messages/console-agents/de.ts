/**
 * Plattform → Administratoren → Konsolen-Agenten (`pages/console-agents`).
 */
export const deConsoleAgents = {
	'cag.tab.grants': 'Agenten',
	'cag.tab.settings': 'Einstellungen',
	'cag.none': '—',
	'cag.never': 'Nie',
	'cag.unit.seconds': 'Sekunden',
	'cag.unit.perMinute': 'pro Minute',
	'cag.unit.sessions': 'Sitzungen',
	'cag.status.active': 'Aktiv',
	'cag.status.suspended': 'Ausgesetzt',
	'cag.status.expired': 'Abgelaufen',
	'cag.status.revoked': 'Widerrufen',
	'cag.filter.all': 'Alle',
	'cag.col.agent': 'Client',
	'cag.col.delegator': 'Handelt für',
	'cag.col.purpose': 'Zweck',
	'cag.col.status': 'Status',
	'cag.col.expires': 'Läuft ab',
	'cag.col.used': 'Zuletzt verwendet',
	'cag.list.title': 'Agent-Freigaben',
	'cag.list.info':
		'Eine Freigabe erlaubt einem KI-Agenten, die Admin-API im Namen eines Administrators zu nutzen: mit den darin aufgeführten Berechtigungen und bis zum Ablaufdatum.',
	'cag.list.failed': 'Die Freigaben konnten nicht geladen werden',
	'cag.list.open': '{name} öffnen',
	'cag.list.noMatch': 'Keine Freigabe hat diesen Status',
	'cag.list.empty': 'Kein Agent hat eine Freigabe',
	'cag.list.emptyBody':
		'Hier stehen die Agenten, die die Admin-API im Namen eines Administrators nutzen dürfen.',
	'cag.d.back': 'Konsolen-Agenten',
	'cag.d.notFound': 'Diese Freigabe gibt es nicht',
	'cag.d.failed': 'Die Freigabe konnte nicht geladen werden',
	'cag.d.expiredNote':
		'Diese Freigabe ist abgelaufen, der Agent kann sie nicht verwenden. Wird sie ausgesetzt und wieder aufgenommen, erhält sie ein neues Ablaufdatum.',
	'cag.d.suspendedNote':
		'Diese Freigabe ist ausgesetzt. Bis zur Wiederaufnahme kann der Agent die Admin-API damit nicht nutzen.',
	'cag.d.consentNeeded':
		'Der Administrator, für den der Agent handelt, hat der aktuellen Fassung dieser Freigabe noch nicht zugestimmt. Bis dahin erhält der Agent kein Token.',
	'cag.d.preauthorizationNeeded':
		'Die aktuelle Fassung dieser Freigabe wurde noch nicht von einem Administrator vorab genehmigt. Bis dahin erhält der Agent kein Token.',
	'cag.d.overview': 'Übersicht',
	'cag.d.more': 'Weitere Angaben',
	'cag.d.client': 'Client-ID',
	'cag.d.machine': 'Maschine',
	'cag.d.grantor': 'Erteilt von',
	'cag.d.delegation': 'Art der Genehmigung',
	'cag.d.revokedAt': 'Widerrufen am',
	'cag.d.revokedBy': 'Widerrufen von',
	'cag.d.id': 'Freigabe-ID',
	'cag.d.management': 'Verwaltung',
	'cag.d.taskSet': 'Aufgabensatz',
	'cag.d.scopePolicy': 'Bereichsrichtlinie',
	'cag.d.versioned': '{id} (Version {version})',
	'cag.d.consentVersion': 'Version der Zustimmung',
	'cag.d.generation': 'Generation',
	'cag.d.created': 'Erstellt',
	'cag.d.updated': 'Aktualisiert',
	'cag.d.allowed': 'Was der Agent darf',
	'cag.d.allowed.info':
		'Der Agent kann nie mehr als der Administrator, für den er handelt: Verliert dieser eine Berechtigung, verliert sie auch der Agent.',
	'cag.d.permissions': 'Berechtigungen',
	'cag.d.scopes': 'OAuth-Scopes',
	'cag.delegation.user_consent': 'Zustimmung des Administrators, für den er handelt',
	'cag.delegation.admin_pre_authorized': 'Vorab von einem Administrator genehmigt',
	'cag.delegation.task_approved': 'Genehmigung pro Aufgabe',
	'cag.management.managed': 'Administratoren',
	'cag.management.system_managed': 'Das System',
	'cag.suspend': 'Aussetzen',
	'cag.suspend.title': 'Diese Freigabe aussetzen?',
	'cag.suspend.body':
		'Der Agent kann die Admin-API mit dieser Freigabe nicht mehr nutzen, seine Tokens werden widerrufen. Sie können die Freigabe später wieder aufnehmen.',
	'cag.resume': 'Wieder aufnehmen',
	'cag.resume.title': 'Diese Freigabe wieder aufnehmen?',
	'cag.resume.body':
		'Die Freigabe gilt ab jetzt 30 Tage. Der Agent kann sie erst wieder nutzen, wenn die Zustimmung oder Vorabgenehmigung neu erteilt wurde.',
	'cag.revoke': 'Widerrufen',
	'cag.revoke.title': 'Freigabe widerrufen',
	'cag.revoke.desc':
		'Beendet den Zugriff des Agenten endgültig. Eine widerrufene Freigabe kann nicht wieder aufgenommen werden.',
	'cag.revoke.confirmTitle': 'Freigabe von {name} widerrufen?',
	'cag.revoke.confirmBody':
		'Das kann nicht rückgängig gemacht werden. Der Agent kann diese Freigabe nicht mehr nutzen, seine Tokens werden widerrufen. Für erneuten Zugriff ist eine neue Freigabe nötig.',
	'cag.revoke.suspended':
		'Eine ausgesetzte Freigabe kann nicht widerrufen werden. Nehmen Sie sie erst wieder auf und widerrufen Sie sie dann. Dazwischen kann der Agent sie nur nutzen, wenn die Zustimmung oder Vorabgenehmigung neu erteilt wird.',
	'cag.toast.suspended': 'Freigabe ausgesetzt',
	'cag.toast.resumed': 'Freigabe wieder aufgenommen',
	'cag.toast.revoked': 'Freigabe widerrufen',
	'cag.toast.saved': 'Einstellungen gespeichert',
	'cag.h.title': 'Verlauf',
	'cag.h.failed': 'Der Verlauf konnte nicht geladen werden',
	'cag.h.empty': 'Zu dieser Freigabe ist nichts aufgezeichnet',
	'cag.h.more': 'Ältere Ereignisse anzeigen',
	'cag.h.moreFailed': 'Ältere Ereignisse konnten nicht geladen werden',
	'cag.h.cut': 'Es werden nur die neuesten {n} Ereignisse angezeigt.',
	'cag.h.mayLag': 'Die neuesten Ereignisse erscheinen hier eventuell erst nach einer Weile.',
	'cag.h.col.action': 'Ereignis',
	'cag.h.col.actor': 'Von',
	'cag.h.col.result': 'Ergebnis',
	'cag.h.col.at': 'Zeitpunkt',
	'cag.h.result.success': 'Erfolg',
	'cag.h.result.failure': 'Fehler',
	'cag.action.agent.grant.created': 'Freigabe erstellt',
	'cag.action.agent.grant.updated': 'Freigabe geändert',
	'cag.action.agent.grant.suspended': 'Freigabe ausgesetzt',
	'cag.action.agent.grant.resumed': 'Freigabe wieder aufgenommen',
	'cag.action.agent.grant.revoked': 'Freigabe widerrufen',
	'cag.action.agent.consent.granted': 'Zustimmung erteilt',
	'cag.action.agent.token.issued': 'Token ausgestellt',
	'cag.action.agent.token.refreshed': 'Token erneuert',
	'cag.action.agent.mcp.tool.executed': 'Vorgang ausgeführt',
	'cag.action.agent.mcp.tool.denied': 'Vorgang abgelehnt',
	'cag.action.agent.mcp.tool.failed': 'Vorgang fehlgeschlagen',
	'cag.action.agent.elevation.requested': 'Bestätigung angefordert',
	'cag.action.agent.elevation.granted': 'Bestätigung erteilt',
	'cag.action.agent.elevation.denied': 'Bestätigung verweigert',
	'cag.set.failed': 'Die Einstellungen konnten nicht geladen werden',
	'cag.set.general': 'Agentenzugriff',
	'cag.set.enabled': 'Konsolen-Agenten zulassen',
	'cag.set.enabled.desc':
		'Agenten mit gültiger Freigabe können die Admin-API dieses Mandanten nutzen. Ausgeschaltet wird jede Anfrage eines Agenten abgelehnt.',
	'cag.set.maxTokenTtlSeconds': 'Gültigkeit des Zugriffstokens',
	'cag.set.maxTokenTtlSeconds.info':
		'Wie lange ein Zugriffstoken für einen Agenten höchstens gilt. 60 bis 900 Sekunden.',
	'cag.set.limits': 'Grenzwerte',
	'cag.set.limits.desc': 'Sie gelten für jede Freigabe einzeln.',
	'cag.set.requestRateLimitPerMinute': 'Anfragen',
	'cag.set.requestRateLimitPerMinute.info':
		'Alle Anfragen eines Agenten zusammen, auch solche, die nur seine Möglichkeiten auflisten. 10 bis 10.000.',
	'cag.set.sessionInitializationRateLimitPerMinute': 'Neue Sitzungen',
	'cag.set.sessionInitializationRateLimitPerMinute.info':
		'Wie viele Sitzungen ein Agent beginnen darf. 1 bis 1.000, höchstens so viele wie die Anfragen oben.',
	'cag.set.maxConcurrentSessions': 'Gleichzeitige Sitzungen',
	'cag.set.maxConcurrentSessions.info':
		'Wie viele Sitzungen ein Agent gleichzeitig offen halten darf. 1 bis 1.000.',
	'cag.set.rateLimitPerMinute': 'Ausführungen eines Vorgangs',
	'cag.set.rateLimitPerMinute.info':
		'Wie oft ein Agent denselben Vorgang ausführen darf. 1 bis 1.000.',
	'cag.set.publicClientStandardRateLimitPerMinute': 'Änderungen durch öffentliche Clients',
	'cag.set.publicClientStandardRateLimitPerMinute.info':
		'Wie oft ein Agent, dessen Client weder Geheimnis noch eigenen Schlüssel hat, denselben ändernden Vorgang ausführen darf. 1 bis 60, höchstens so oft wie die Ausführungen eines Vorgangs oben.',
	'cag.set.elevation': 'Bestätigung riskanter Vorgänge',
	'cag.set.elevation.unused':
		'Diese beiden Einstellungen werden gespeichert, aber noch nicht angewendet: Eine Änderung wirkt sich nicht darauf aus, wie Vorgänge bestätigt werden.',
	'cag.set.elevationMode': 'Art der Bestätigung',
	'cag.set.elevationMode.info':
		'Wer einen riskanten Vorgang bestätigt, bevor der Agent ihn ausführt.',
	'cag.set.mode.self_reauth': 'Der Administrator, für den er handelt, meldet sich erneut an',
	'cag.set.mode.approval': 'Eine Genehmigungsanfrage',
	'cag.set.mode.both': 'Eine der beiden Arten',
	'cag.set.elevationTtlSeconds': 'Gültigkeit einer Bestätigung',
	'cag.set.elevationTtlSeconds.info':
		'Wie lange ein bestätigter Vorgang noch ausgeführt werden kann. 60 bis 300 Sekunden.',
	'cag.set.range': 'Geben Sie eine Zahl von {min} bis {max} ein.',
	'cag.set.overRequests': 'Der Wert darf nicht über der Zahl der Anfragen liegen.',
	'cag.set.overActions': 'Der Wert darf nicht über den Ausführungen eines Vorgangs liegen.',
	'cag.set.changedElsewhere':
		'Die Einstellungen wurden anderswo geändert, nachdem diese Seite sie gelesen hatte. Es wurde nichts gespeichert. Beim Neuladen erscheinen die aktuellen Werte, Ihre Änderungen gehen verloren.',
	'cag.set.reload': 'Neu laden',
	'cag.error.off':
		'Konsolen-Agenten sind für diesen Mandanten ausgeschaltet. Lassen Sie sie zuerst im Tab „Einstellungen“ zu.',
	'cag.error.notFound': 'Diese Freigabe gibt es nicht mehr.',
	'cag.error.changed':
		'Die Freigabe wurde geändert, seit diese Seite sie gelesen hat. Prüfen Sie den aktuellen Stand und versuchen Sie es erneut.',
	'cag.error.exists':
		'Dieser Agent hat für denselben Administrator bereits eine andere aktive Freigabe.',
	'cag.error.configuration':
		'Der Aufgabensatz oder die Bereichsrichtlinie dieser Freigabe ist nicht mehr gültig, sie kann nicht wieder aufgenommen werden.',
	'cag.error.beyondYou':
		'Die Freigabe enthält eine Berechtigung, die Sie nicht haben. Sie können sie daher nicht wieder aufnehmen.',
	'cag.error.client':
		'Den Client des Agenten gibt es nicht mehr, oder er darf diese Scopes nicht mehr anfordern.',
	'cag.error.participant':
		'Ein Administrator dieser Freigabe ist nicht mehr aktiv oder hat die nötige Berechtigung nicht.',
	'cag.error.machine':
		'Die Maschine, als die sich der Agent anmeldet, ist nicht aktiv oder ihr fehlt eine Berechtigung.',
	'cag.error.settingsInvalid': 'Die API hat diese Werte nicht angenommen. Prüfen Sie die Zahlen.',
	'cag.error.forbidden': 'Dafür fehlt Ihnen die Berechtigung.',
	'cag.error.refused':
		'Die API hat dies abgelehnt. Möglicherweise passen die Berechtigungen der Freigabe nicht mehr zu denen ihrer Administratoren.',
	'cag.error.paused':
		'Die Umgebung wird gerade aktualisiert und nimmt keine Änderungen an. Versuchen Sie es etwas später erneut.',
	'cag.error.generic': 'Etwas ist schiefgelaufen. Versuchen Sie es erneut.'
};
