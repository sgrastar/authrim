import type { jaLifecycle } from './ja';

export const deLifecycle: Record<keyof typeof jaLifecycle, string> = {
	'set.section.guests': 'Gastkonten',
	'set.section.guests.desc': 'Wie Gäste gelöscht werden und wie sie zu vollwertigen Konten werden.',
	'set.section.unfinishedSignups': 'Nicht abgeschlossene Registrierungen',
	'set.section.unfinishedSignups.desc':
		'Was mit den Konten nie abgeschlossener Registrierungen geschieht.',
	'set.section.unfinishedSignups.advanced':
		'Wie viele pro Wartungslauf gelöscht werden und wie lange',
	'set.section.deletedAccounts': 'Gelöschte Konten',
	'set.section.deletedAccounts.desc':
		'Der Löschnachweis und ob sich dieselbe E-Mail-Adresse erneut registrieren darf.',
	'lc.guests.title': 'Liste der Gastkonten',
	'lc.guests.count': 'Konten: {n}',
	'lc.guests.countMore': '{n} Konten angezeigt, es gibt weitere',
	'lc.guests.empty': 'Keine Gastkonten',
	'lc.guests.more': 'Mehr laden',
	'lc.guests.moreFailed':
		'Die nächsten Konten konnten nicht geladen werden. Bitte erneut versuchen.',
	'lc.refresh': 'Neu laden',
	'lc.col.account': 'Konto-ID',
	'lc.col.status': 'Status',
	'lc.col.created': 'Erstellt',
	'lc.col.age': 'Alter',
	'lc.col.due': 'Löschdatum',
	'lc.col.dueNow': 'Aktuelles Löschdatum',
	'lc.col.dueAfter': 'Löschdatum nach dem Anwenden',
	'lc.age': 'Tage: {n}',
	'lc.due.none': 'Keines',
	'lc.due.passed': 'Überfällig',
	'lc.retrying': 'Löschung wird wiederholt',
	'lc.phase.active': 'Gast',
	'lc.phase.upgrading': 'Wird umgewandelt',
	'lc.phase.registered': 'Registriert',
	'lc.phase.deleting': 'Wird gelöscht',
	'lc.phase.deleted': 'Gelöscht',
	'lc.retention.title': 'Löscheinstellung auf vorhandene Gäste anwenden',
	'lc.retention.desc':
		'Die Löscheinstellung unten gilt nur für neue Gäste. Prüfen Sie die Folgen für vorhandene Gäste und wenden Sie sie dann an.',
	'lc.retention.unsaved': 'Es gibt nicht gespeicherte Änderungen. Speichern Sie vor der Vorschau.',
	'lc.retention.preview': 'Vorschau',
	'lc.retention.again': 'Vorschau von vorn',
	'lc.retention.nextPage': 'Die nächsten 100 ansehen',
	'lc.retention.apply': 'Anwenden',
	'lc.retention.close': 'Schließen',
	'lc.retention.setting': 'Gespeicherte Einstellung',
	'lc.retention.off': 'Automatisches Löschen ist aus',
	'lc.retention.days': 'Löschung {n} Tage nach Erstellung',
	'lc.retention.changed': 'Geänderte Daten',
	'lc.retention.dueNow': 'Bereits überfällig',
	'lc.retention.none': 'Es gibt keine betroffenen Gäste.',
	'lc.retention.cannotApply':
		'Zum Anwenden ist die Berechtigung zum Ändern dieser Einstellungen nötig.',
	'lc.retention.done':
		'Angewendet. Geändert: {applied}. Unverändert: {unchanged}. Übersprungen, weil sich das Konto geändert hat: {skipped}.',
	'lc.retention.expired':
		'Diese Vorschau ist nicht mehr gültig (15 Minuten sind vergangen oder die Einstellung wurde geändert). Bitte erneut ansehen.',
	'lc.retention.previewFailed':
		'Die Vorschau konnte nicht erstellt werden. Bitte erneut versuchen.',
	'lc.retention.applyFailed':
		'Das Anwenden wurde möglicherweise unterbrochen. Dieselbe Vorschau kann erneut angewendet werden.',
	'lc.confirm.deleteTitle': 'Löschdaten festlegen?',
	'lc.confirm.deleteNowBody':
		'Gäste mit geändertem Löschdatum: {n}. Davon bereits überfällig und beim nächsten Wartungslauf gelöscht: {due}. Ein gelöschtes Konto kann nicht wiederhergestellt werden.',
	'lc.confirm.deleteBody':
		'Gäste mit geändertem Löschdatum: {n}. Zum Datum löscht die Wartung das Konto; es kann nicht wiederhergestellt werden.',
	'lc.confirm.keepTitle': 'Löschdaten entfernen?',
	'lc.confirm.keepBody': 'Gäste, deren Löschdatum entfernt wird: {n}. Es wird kein Konto gelöscht.',
	'set.k.account-lifecycle.guest.deletion_enabled': 'Gastkonten automatisch löschen',
	'set.k.account-lifecycle.guest.deletion_enabled.desc':
		'Gilt für Gäste, die nach dem Einschalten angelegt werden. Bestehende Konten werden nicht gelöscht.',
	'set.k.account-lifecycle.guest.deletion_after_days': 'Tage bis zum Löschen eines Gasts',
	'set.k.account-lifecycle.guest.deletion_after_days.desc':
		'Gezählt ab dem Anlegen des Kontos, nicht ab der letzten Verwendung.',
	'set.k.account-lifecycle.guest.upgrade_enabled': 'Gästen ein vollwertiges Konto ermöglichen',
	'set.k.account-lifecycle.guest.upgrade_enabled.desc':
		'Ein Gast kann ein Anmeldeverfahren hinzufügen und dasselbe Konto behalten.',
	'set.k.account-lifecycle.guest.upgrade_hold_minutes':
		'Wartezeit der Löschung, während ein Gast umgewandelt wird (Minuten)',
	'set.k.account-lifecycle.registration.cleanup_enabled':
		'Nicht abgeschlossene Registrierungen löschen',
	'set.k.account-lifecycle.registration.cleanup_enabled.desc':
		'Löscht die Konten abgebrochener Registrierungen nach Ablauf der Frist (alle 6 Stunden).',
	'set.k.account-lifecycle.registration.pending_ttl_hours':
		'Stunden bis zum Löschen einer nicht abgeschlossenen Registrierung',
	'set.k.account-lifecycle.registration.pending_ttl_hours.desc':
		'Danach ist eine neue Registrierung mit derselben E-Mail-Adresse möglich.',
	'set.k.account-lifecycle.registration.cleanup_max_per_run':
		'Höchstzahl gelöschter Registrierungen je Durchlauf',
	'set.k.account-lifecycle.registration.cleanup_time_budget_seconds':
		'Zeit für das Löschen nicht abgeschlossener Registrierungen je Durchlauf (Sekunden)',
	'set.k.account-lifecycle.deletion.tombstone_retention_days':
		'Aufbewahrung des Löschvermerks eines Kontos (Tage)',
	'set.k.account-lifecycle.deletion.tombstone_retention_days.desc':
		'Der Vermerk nennt Zeitpunkt, Urheber und Grund. Gilt für danach gelöschte Konten.',
	'set.k.account-lifecycle.deletion.block_reregistration':
		'Neue Konten für gelöschte E-Mail-Adressen abweisen',
	'set.k.account-lifecycle.deletion.block_reregistration.desc':
		'Solange der Löschvermerk besteht, können weder die Person selbst noch Administratoren ein Konto mit derselben Adresse anlegen. Die Ablehnung verrät nicht, dass das Konto gelöscht wurde.'
};
