import type { jaPlatformAdmins } from './ja';

export const dePlatformAdmins: Record<keyof typeof jaPlatformAdmins, string> = {
	'pa.home.failed': 'Der Standardmandant dieser Umgebung konnte nicht ermittelt werden.',
	'pa.roles.needsUsersRead':
		'Um den Standardmandanten dieser Umgebung zu ermitteln, ist die Berechtigung zum Anzeigen von Administratoren (admin:admin_users:read) erforderlich.',
	'pa.list.desc':
		'Administratoren mit einer Rolle für alle Mandanten. Sie gehören zum Standardmandanten dieser Umgebung.',
	'pa.col.roles': 'Rollen für alle Mandanten',
	'pa.last':
		'Dieser Administrator kann weder gesperrt noch gelöscht werden: Es bliebe kein aktiver Plattformadministrator übrig oder nur solche mit befristeter Rolle. Laden Sie zuerst einen weiteren Superadministrator ein.',
	'pa.scope.home': 'Standardmandant',
	'pa.grant.desc':
		'Weist diesem Administrator die Rolle direkt und für alle Mandanten zu. Superadministratoren können nur per Einladung hinzugefügt werden.',
	'pa.invite.scope':
		'Die Rolle gilt für alle Mandanten. Die eingeladene Person gehört dann zum Standardmandanten dieser Umgebung.',
	'pa.elsewhere.title': 'Administratoren aus anderen Mandanten',
	'pa.elsewhere.desc':
		'Sie haben eine Rolle für alle Mandanten, gehören aber nicht zum Standardmandanten. Um sie zu ändern, wählen Sie ihren Mandanten aus und öffnen Sie in den Einstellungen „Administratoren“.',
	'pa.elsewhere.tenant': 'Gehört zu',
	'pa.roles.desc':
		'Rollen, die für alle Mandanten vergeben werden können. Die integrierten Rollen gelten in allen Mandanten; die eigenen Rollen stammen aus dem Standardmandanten dieser Umgebung.',
	'pa.roles.holders':
		'Zeigt nur Administratoren des Standardmandanten, denen die Rolle direkt zugewiesen wurde, nicht jene, die sie über eine Gruppe haben.',
	'pa.roles.delete':
		'Löscht diese Rolle des Standardmandanten. Solange ein Administrator sie hat, kann sie nicht gelöscht werden. Dies kann nicht rückgängig gemacht werden.',
	'pa.kind.custom': 'Eigene',

	'pi.title': 'Einladungen zur Registrierung',
	'pi.desc':
		'Links, über die sich Personen als Endbenutzer eines Mandanten registrieren. Einladungen für Administratoren sind nicht enthalten.',
	'pi.cut': 'Bei Mandanten mit vielen Einladungen werden nur die neuesten 100 angezeigt.',
	'pi.tenant.all': 'Alle Mandanten',
	'pi.showExpired': 'Auch abgelaufene anzeigen',
	'pi.col.invitee': 'Eingeladen',
	'pi.col.tenant': 'Mandant',
	'pi.col.gives': 'Bei Registrierung vergeben',
	'pi.col.state': 'Status',
	'pi.col.uses': 'Nutzungen',
	'pi.col.expires': 'Läuft ab',
	'pi.col.actions': 'Aktionen für die Einladung: {name}',
	'pi.anyone': 'Alle, die den Link haben',
	'pi.nothing': 'Nichts',
	'pi.group': 'Gruppe: {id}',
	'pi.uses.unlimited': '{count} (unbegrenzt)',
	'pi.state.open': 'Offen',
	'pi.state.used': 'Verwendet',
	'pi.state.expired': 'Abgelaufen',
	'pi.empty': 'Keine Einladungen',
	'pi.loadFailed': 'Die Einladungen konnten nicht geladen werden.',
	'pi.unavailable': 'Mandanteneinladungen sind in dieser Umgebung nicht verfügbar',
	'pi.unread': 'Die Einladungen dieser Mandanten konnten nicht geladen werden: {tenants}',
	'pi.cancel': 'Einladung zurückziehen',
	'pi.cancel.title': 'Einladung zurückziehen: {name}?',
	'pi.cancel.body':
		'Der Einladungslink zu {tenant} funktioniert dann nicht mehr und die Einladung verschwindet aus der Liste. Dies kann nicht rückgängig gemacht werden.',
	'pi.cancelled': 'Einladung zurückgezogen'
};
