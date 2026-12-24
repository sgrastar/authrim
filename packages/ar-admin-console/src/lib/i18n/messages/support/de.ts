import type { jaSupport } from './ja';

export const deSupport: Record<keyof typeof jaSupport, string> = {
	'set.k.credential-enrolment.link_ttl_seconds':
		'Gültigkeit des Links zur Passkey-Registrierung (Sekunden)',
	'set.k.credential-enrolment.link_ttl_seconds.desc':
		'Wie lange ein von Administratoren ausgestellter Link gilt. Kürzer ist sicherer.',
	'set.k.credential-enrolment.min_issued_at_ms':
		'Vor diesem Zeitpunkt ausgestellte Links zur Passkey-Registrierung abweisen (Millisekunden)',
	'set.k.credential-enrolment.min_issued_at_ms.desc':
		'In Millisekunden seit dem 1. Januar 1970 (UTC). Macht frühere Links nach einem Umzug in ein anderes Rechenzentrum ungültig. Bei 0 wird keiner abgewiesen.',
	'set.k.support_ops.allow_self_approval':
		'Support-Vorgänge: Freigabe der eigenen Anfrage zulassen',
	'set.k.support_ops.allow_self_approval.desc':
		'Lassen Sie dies ausgeschaltet, wenn das Vier-Augen-Prinzip gilt.',
	'set.k.support_ops.duty_separation': 'Support-Vorgänge: Aufgabentrennung',
	'set.k.support_ops.duty_separation.requester_approver': 'Anfrage und Freigabe trennen',
	'set.k.support_ops.duty_separation.requester_approver_executor':
		'Anfrage, Freigabe und Ausführung trennen',
	'set.section.passkeyLinks': 'Links zur Passkey-Registrierung',
	'set.section.passkeyLinks.desc':
		'Für die Links, die auf der Seite eines Benutzers ausgestellt werden.',
	'set.section.passkeyLinks.advanced': 'Früher ausgestellte Links abweisen',
	'set.section.supportApprovals': 'Freigabe von Support-Vorgängen',
	'sop.action.suspend': 'Konten anhalten',
	'sop.action.suspend.desc':
		'Beendet alle Sitzungen der Konten und verhindert die Anmeldung. Für alle zugleich lässt es sich nicht rückgängig machen.',
	'sop.actions.title': 'Sammelaktionen mit Freigabe',
	'sop.actions.desc':
		'Diese Seite zeigt sie nur an. Angefragt, freigegeben und ausgeführt werden sie über die Admin API.',
	'sop.actions.empty': 'Keine Aktionen verfügbar',
	'sop.actions.forbidden': 'Sie können Support-Vorgänge nicht sehen',
	'sop.actions.unavailable': 'Diese Umgebung bietet keine Support-Vorgänge',
	'sop.col.action': 'Aktion',
	'sop.col.approval': 'Freigabe',
	'sop.col.minimum': 'Mindestzahl an Konten',
	'sop.col.requested': 'Angefragt',
	'sop.col.by': 'Angefragt von',
	'sop.col.reason': 'Grund',
	'sop.approval.needed': 'Erforderlich',
	'sop.approval.none': 'Nicht erforderlich',
	'sop.approval.pending': 'Ausstehend',
	'sop.approval.partially_approved': 'Teilweise freigegeben',
	'sop.approval.approved': 'Freigegeben',
	'sop.approval.denied': 'Abgelehnt',
	'sop.approval.expired': 'Abgelaufen',
	'sop.approval.cancelled': 'Abgebrochen',
	'sop.accounts': 'Konten: {count}',
	'sop.accountsRange': 'Konten: {from}–{to}',
	'sop.hidden': 'Ausgeblendet, zu wenige Konten',
	'sop.count.title': 'Wie viele Konten angehalten würden',
	'sop.count.desc':
		'Zählt die aktiven Konten, auf die die Bedingungen zutreffen. Kein Konto wird geändert.',
	'sop.count.info':
		'Damit niemand erkennbar wird, werden Zahlen als Bereich angegeben und kleine Zahlen weggelassen. Jede Zählung wird im Audit-Protokoll festgehalten.',
	'sop.count.created': 'Registriert',
	'sop.count.email': 'E-Mail-Adresse bestätigt',
	'sop.count.email.any': 'Beliebig',
	'sop.count.email.yes': 'Bestätigt',
	'sop.count.email.no': 'Nicht bestätigt',
	'sop.count.run': 'Konten zählen',
	'sop.count.matched': 'Bedingungen treffen zu',
	'sop.count.actionable': 'Können angehalten werden',
	'sop.count.blocked': 'Können nicht angehalten werden',
	'sop.count.forbidden': 'Sie dürfen Konten nicht zählen.',
	'sop.count.unverified': 'Die Zahl konnte nicht bestätigt werden. Bitte versuchen Sie es erneut.',
	'sop.count.failed': 'Die Konten konnten nicht gezählt werden. Bitte versuchen Sie es erneut.',
	'sop.requests.title': 'Letzte Anfragen',
	'sop.requests.info':
		'Die Support-Vorgänge unter den neuesten {count} Freigabeanfragen dieses Mandanten.',
	'sop.requests.open': 'Anfrage „{reason}“ öffnen',
	'sop.requests.empty': 'Keine aktuellen Anfragen',
	'sop.requests.forbidden': 'Sie können die Anfragen nicht sehen',
	'sop.case': 'Supportfall {id}',
	'sop.detail.title': 'Details der Anfrage',
	'sop.detail.accounts': 'Betrifft',
	'sop.detail.case': 'Supportfall',
	'sop.detail.approvedBy': 'Freigegeben von',
	'sop.detail.state': 'Fortschritt',
	'sop.detail.stateFailed': 'Der Fortschritt konnte nicht geladen werden.',
	'sop.detail.succeeded': 'Erledigt',
	'sop.detail.failed': 'Nicht erledigt',
	'sop.detail.updated': 'Zuletzt geändert',
	'sop.detail.actionId': 'Aktions-ID',
	'sop.detail.copyActionId': 'Aktions-ID kopieren',
	'sop.state.approval_required': 'Noch nicht ausgeführt',
	'sop.state.approved': 'Noch nicht ausgeführt',
	'sop.state.running': 'Wird ausgeführt',
	'sop.state.completed': 'Abgeschlossen',
	'sop.state.failed': 'Konnte nicht abgeschlossen werden',
	'sop.state.cancelled': 'Abgebrochen'
};
