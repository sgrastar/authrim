import type { jaProtectedResources } from './ja';

export const deProtectedResources: Record<keyof typeof jaProtectedResources, string> = {
	'res.noAccess': 'Sie dürfen die geschützten Ressourcen nicht einsehen.',
	'res.tab.types': 'Ressourcentypen',
	'res.tab.resources': 'Registrierte Ressourcen',
	'res.tab.permissions': 'Berechtigungen pro Ressource',
	'res.col.type': 'Ressourcentyp',
	'res.col.id': 'Ressourcen-ID',
	'res.col.owner': 'Eigentümer',
	'res.col.group': 'Gruppe',
	'res.col.attributes': 'Attribute',
	'res.col.updated': 'Aktualisiert',
	'res.filter.type': 'Typ (exakt)',
	'res.filter.id': 'Ressourcen-ID (exakt)',
	'res.filter.allHolders': 'Alle',
	'res.more': 'Mehr laden',
	'res.moreFailed':
		'Die nächsten Einträge konnten nicht geladen werden. Bitte versuchen Sie es erneut.',
	'res.name.invalid':
		'Beginnen Sie mit einem Kleinbuchstaben; erlaubt sind Kleinbuchstaben, Ziffern und „_“, höchstens 64 Zeichen.',
	'res.id.invalid': 'Geben Sie höchstens 256 Zeichen ohne Leerzeichen und Doppelpunkte ein.',
	'res.type.info':
		'Wenn eine Anwendung die Check API mit dem eigenen Zugriffstoken des Benutzers fragt, legt dies je Ressourcentyp fest, welche Beziehung (ReBAC) welche Aktion erlaubt.',
	'res.type.col.actions': 'Aktionen',
	'res.type.col.action': 'Aktion',
	'res.type.col.relation': 'Erlaubende Beziehung',
	'res.type.create': 'Typ hinzufügen',
	'res.type.open': '{name} öffnen',
	'res.type.noActions': 'Keine Aktionen festgelegt',
	'res.type.moreActions': '{n} weitere',
	'res.type.loadFailed': 'Die Ressourcentypen konnten nicht geladen werden',
	'res.type.loadFailedOne': 'Dieser Ressourcentyp konnte nicht geladen werden',
	'res.type.empty': 'Noch keine Ressourcentypen',
	'res.type.emptyBody':
		'Nicht nötig, wenn nur Rollen und Berechtigungen pro Ressource entscheiden.',
	'res.type.new.title': 'Ressourcentyp hinzufügen',
	'res.type.new.submit': 'Hinzufügen',
	'res.type.new.hint':
		'Derselbe Name, den die Anwendung an die Check API sendet. Er kann später nicht geändert werden.',
	'res.type.exists': '„{name}“ ist bereits vorhanden.',
	'res.type.toast.created': '„{name}“ hinzugefügt',
	'res.type.toast.replaced':
		'„{name}“ wurde im selben Moment von jemand anderem angelegt; dessen Aktionen wurden jetzt durch eine leere Liste ersetzt. Die vorherigen Aktionen stehen im Audit-Log.',
	'res.type.toast.saved': 'Aktionen gespeichert',
	'res.type.toast.deleted': '„{name}“ gelöscht',
	'res.type.back': 'Geschützte Ressourcen',
	'res.type.notFound': 'Dieser Ressourcentyp ist nicht eingerichtet',
	'res.type.readOnly':
		'Nur Ansicht. Änderungen erfordern einen Mandantenadministrator mit der Berechtigung zum Ändern von Rollen.',
	'res.type.actions': 'Aktionen und Beziehungen',
	'res.type.actionsDesc':
		'Gilt für Prüfungen mit dem eigenen Zugriffstoken des Benutzers und nur, solange „Beziehungen (ReBAC)“ in den Einstellungen aktiviert ist.',
	'res.type.addAction': 'Aktion hinzufügen',
	'res.type.defined': 'Definierte Beziehungen: {names}.',
	'res.type.relationUndefined':
		'Für diesen Typ nicht definiert: Es zählen nur direkt vergebene Beziehungen.',
	'res.type.tooMany': 'Höchstens {max} Aktionen.',
	'res.type.reload': 'Neu laden',
	'res.type.delete.title': 'Ressourcentyp löschen',
	'res.type.delete.desc': 'Löscht die Zuordnung von Aktionen zu Beziehungen.',
	'res.type.delete.action': 'Typ löschen',
	'res.type.delete.confirmTitle': '„{name}“ löschen?',
	'res.type.delete.confirmBody':
		'Prüfungen mit dem eigenen Zugriffstoken des Benutzers erlauben Ressourcen dieses Typs nicht mehr über Beziehungen. Registrierte Ressourcen und Berechtigungen pro Ressource bleiben erhalten.',
	'res.reg.info':
		'Eigentümer, Gruppe und Attribute von Ressourcen, die der Server der Anwendung bei der Check API registriert hat. Werden bei Prüfungen mit dem eigenen Zugriffstoken des Benutzers gelesen.',
	'res.reg.open': 'Details zu {name} öffnen',
	'res.reg.loadFailed': 'Die registrierten Ressourcen konnten nicht geladen werden',
	'res.reg.empty': 'Keine registrierten Ressourcen',
	'res.reg.emptyBody':
		'Der Server der Anwendung registriert sie mit einem Check-API-Schlüssel, der die Operation „resources“ erlaubt.',
	'res.reg.noMatch': 'Keine passende Ressource',
	'res.reg.attributesInvalid': 'Nicht lesbarer Wert',
	'res.holder.user': 'Benutzer',
	'res.holder.group': 'Gruppe',
	'res.holder.role': 'Rolle',
	'res.holder.account': 'Konto',
	'res.perm.info':
		'Erlaubt einem Benutzer, einer Gruppe oder einer Rolle Aktionen auf einer einzelnen Ressource. Die Check API berücksichtigt diese Berechtigungen immer, auch wenn der Ressourcentyp nicht eingerichtet ist.',
	'res.perm.col.holder': 'Vergeben an',
	'res.perm.col.resource': 'Ressource',
	'res.perm.col.ends': 'Ende',
	'res.perm.col.menu': 'Zeilenaktionen',
	'res.perm.menu': 'Aktionen für {name} auf {resource}',
	'res.perm.add': 'Berechtigung hinzufügen',
	'res.perm.remove': 'Löschen',
	'res.perm.remove.title': 'Diese Berechtigung löschen?',
	'res.perm.remove.body':
		'{name} verliert die direkte Berechtigung für {actions} auf {resource}. Was Rollen oder Beziehungen erlauben, bleibt bestehen.',
	'res.perm.loadFailed': 'Die Berechtigungen pro Ressource konnten nicht geladen werden',
	'res.perm.empty': 'Noch keine Berechtigungen pro Ressource',
	'res.perm.emptyBody':
		'Fügen Sie eine hinzu, um bestimmten Personen oder Gruppen nur bestimmte Ressourcen zu erlauben.',
	'res.perm.noMatch': 'Keine passende Berechtigung',
	'res.perm.none': 'Keine direkte Berechtigung auf dieser Ressource.',
	'res.perm.new.title': 'Berechtigung pro Ressource hinzufügen',
	'res.perm.new.submit': 'Hinzufügen',
	'res.perm.rolePlaceholder': 'Rollenname',
	'res.perm.actionsHint': '„*“ steht für alle Aktionen.',
	'res.perm.actionsRequired': 'Geben Sie mindestens eine Aktion ein.',
	'res.perm.toast.added': 'Berechtigung hinzugefügt',
	'res.perm.toast.removed': 'Berechtigung gelöscht',
	'res.perm.state.effective': 'Wirksam',
	'res.perm.state.inactive': 'Deaktiviert',
	'res.perm.state.conditional': 'Nicht angewendet: mit Bedingung',
	'res.perm.state.entitlement': 'Berechtigungsmerkmal aus der Bereitstellung',
	'res.perm.state.unusable': 'Nicht angewendet: nicht lesbar',
	'res.error.typeChanged':
		'Es wurde nichts gespeichert: Ein anderer Administrator hat diesen Typ geändert oder gelöscht. Laden Sie ihn neu und nehmen Sie Ihre Änderungen erneut vor.',
	'res.error.typeForbidden':
		'Sie dürfen dies nicht tun. Erforderlich ist ein Mandantenadministrator mit der Berechtigung zum Ändern oder Löschen von Rollen.',
	'res.error.permissionForbidden': 'Dafür ist die Berechtigung zum Ändern von Rollen erforderlich.',
	'res.error.permissionExists':
		'Für diesen Empfänger besteht bereits eine Berechtigung auf dieser Ressource (auch abgelaufene und deaktivierte zählen). Löschen Sie sie und fügen Sie sie neu hinzu, um sie zu ändern.'
};
