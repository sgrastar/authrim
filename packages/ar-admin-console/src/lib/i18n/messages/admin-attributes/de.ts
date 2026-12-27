import type { jaAdminAttributes } from './ja';

export const deAdminAttributes: Record<keyof typeof jaAdminAttributes, string> = {
	'aat.notEnforced':
		'Diese Attribute werden hier gespeichert, aber die Admin-API verwendet sie noch nicht, um Anfragen zuzulassen oder abzulehnen. Was ein Administrator darf, bestimmen seine Rollen und Berechtigungen.',
	'aat.create': 'Neues Attribut',
	'aat.system': 'System',
	'aat.yes': 'Ja',
	'aat.no': 'Nein',

	'aat.list.title': 'Attributdefinitionen',
	'aat.list.noAccess': 'Sie haben keinen Zugriff auf Administratorattribute',
	'aat.list.loadFailed': 'Die Attribute konnten nicht geladen werden',
	'aat.list.empty': 'Noch keine Attribute',
	'aat.list.emptyBody':
		'Legen Sie fest, welche Attribute Administratoren haben können, etwa eine Abteilung oder eine Freigabestufe.',
	'aat.list.open': '{name} öffnen',
	'aat.list.delete': '{name} löschen',

	'aat.col.name': 'Name',
	'aat.col.displayName': 'Anzeigename',
	'aat.col.type': 'Typ',
	'aat.col.required': 'Pflicht',
	'aat.col.multi': 'Mehrere Werte',
	'aat.col.actions': 'Aktionen',

	'aat.type.string': 'Text',
	'aat.type.enum': 'Auswahl',
	'aat.type.number': 'Zahl',
	'aat.type.boolean': 'Wahr / falsch',
	'aat.type.date': 'Datum',
	'aat.type.array': 'Liste',

	'aat.f.name': 'Name',
	'aat.f.nameHint':
		'Der Name, auf den sich Richtlinien beziehen, etwa „department“. Er kann später nicht geändert werden.',
	'aat.f.fixed': 'Nach dem Anlegen nicht änderbar.',
	'aat.f.type': 'Typ',
	'aat.f.displayName': 'Anzeigename',
	'aat.f.description': 'Beschreibung',
	'aat.f.allowedValues': 'Zulässige Werte',
	'aat.f.min': 'Minimum',
	'aat.f.max': 'Maximum',
	'aat.f.pattern': 'Regulärer Ausdruck',
	'aat.f.patternHint': 'Die Form, der ein Wert entsprechen soll. Leer lassen für keine Vorgabe.',
	'aat.f.required': 'Pflicht',
	'aat.f.requiredBody': 'Vermerkt als Attribut, das jeder Administrator haben sollte.',
	'aat.f.multi': 'Mehrere Werte',
	'aat.f.multiBody': 'Vermerkt als Attribut, von dem ein Administrator mehrere Werte haben kann.',

	'aat.form.note':
		'Die Regeln für Werte werden in der Definition gespeichert. Beim Setzen eines Werts für einen Administrator werden sie noch nicht geprüft.',
	'aat.form.nameRequired': 'Geben Sie einen Namen ein',
	'aat.form.valuesRequired': 'Geben Sie mindestens einen zulässigen Wert ein',
	'aat.form.rangeOrder': 'Das Maximum darf nicht unter dem Minimum liegen',
	'aat.form.patternInvalid': 'Dies ist kein gültiger regulärer Ausdruck',

	'aat.new.title': 'Neues Attribut',
	'aat.new.submit': 'Anlegen',
	'aat.edit.title': 'Attribut bearbeiten',
	'aat.view.system': 'Ein Systemattribut. Es kann nicht geändert oder gelöscht werden.',

	'aat.delete.title': 'Dieses Attribut löschen?',
	'aat.delete.body':
		'Beim Löschen von „{name}“ werden auch alle für Administratoren gesetzten Werte gelöscht. Dies kann nicht rückgängig gemacht werden.',
	'aat.delete.confirm': 'Löschen',

	'aat.toast.created': 'Attribut „{name}“ angelegt',
	'aat.toast.saved': 'Attribut „{name}“ gespeichert',
	'aat.toast.deleted': 'Attribut „{name}“ gelöscht',

	'aat.error.nameTaken': 'Dieser Name wird bereits verwendet',
	'aat.error.forbidden': 'Sie dürfen diese Aktion nicht ausführen',
	'aat.error.notFound': 'Das Attribut wurde nicht gefunden. Möglicherweise wurde es schon gelöscht',
	'aat.error.generic': 'Das hat nicht geklappt. Bitte versuchen Sie es erneut'
};
