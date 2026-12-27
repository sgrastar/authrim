import type { jaAdminAttributes } from './ja';

export const enAdminAttributes: Record<keyof typeof jaAdminAttributes, string> = {
	'aat.notEnforced':
		'These attributes are saved here, but the Admin API does not yet use them to allow or refuse requests. What an administrator can do is decided by their roles and permissions.',
	'aat.create': 'New attribute',
	'aat.system': 'System',
	'aat.yes': 'Yes',
	'aat.no': 'No',

	'aat.list.title': 'Attribute definitions',
	'aat.list.noAccess': 'You do not have access to admin attributes',
	'aat.list.loadFailed': 'The attributes could not be loaded',
	'aat.list.empty': 'No attributes yet',
	'aat.list.emptyBody':
		'Define what administrators can carry as attributes, such as a department or a clearance level.',
	'aat.list.open': 'Open {name}',
	'aat.list.delete': 'Delete {name}',

	'aat.col.name': 'Name',
	'aat.col.displayName': 'Display name',
	'aat.col.type': 'Type',
	'aat.col.required': 'Required',
	'aat.col.multi': 'Multiple values',
	'aat.col.actions': 'Actions',

	'aat.type.string': 'Text',
	'aat.type.enum': 'Choice',
	'aat.type.number': 'Number',
	'aat.type.boolean': 'True / false',
	'aat.type.date': 'Date',
	'aat.type.array': 'Array',

	'aat.f.name': 'Name',
	'aat.f.nameHint': 'The name policies refer to, such as "department". It cannot be changed later.',
	'aat.f.fixed': 'Cannot be changed after creation.',
	'aat.f.type': 'Type',
	'aat.f.displayName': 'Display name',
	'aat.f.description': 'Description',
	'aat.f.allowedValues': 'Allowed values',
	'aat.f.min': 'Minimum',
	'aat.f.max': 'Maximum',
	'aat.f.pattern': 'Regular expression',
	'aat.f.patternHint': 'The form a value should match. Leave empty for none.',
	'aat.f.required': 'Required',
	'aat.f.requiredBody': 'Recorded as an attribute every administrator should have.',
	'aat.f.multi': 'Multiple values',
	'aat.f.multiBody': 'Recorded as an attribute one administrator can hold several values of.',

	'aat.form.note':
		'The rules for values are recorded in the definition. They are not yet checked when a value is set for an administrator.',
	'aat.form.nameRequired': 'Enter a name',
	'aat.form.valuesRequired': 'Enter at least one allowed value',
	'aat.form.rangeOrder': 'The maximum must not be below the minimum',
	'aat.form.patternInvalid': 'This is not a valid regular expression',

	'aat.new.title': 'New attribute',
	'aat.new.submit': 'Create',
	'aat.edit.title': 'Edit attribute',
	'aat.view.system': 'A system attribute. It cannot be changed or deleted.',

	'aat.delete.title': 'Delete this attribute?',
	'aat.delete.body':
		'Deleting "{name}" also deletes every value of it set for administrators. This cannot be undone.',
	'aat.delete.confirm': 'Delete',

	'aat.toast.created': 'Attribute "{name}" created',
	'aat.toast.saved': 'Attribute "{name}" saved',
	'aat.toast.deleted': 'Attribute "{name}" deleted',

	'aat.error.nameTaken': 'This name is already used',
	'aat.error.forbidden': 'You do not have permission to do this',
	'aat.error.notFound': 'The attribute was not found. It may already have been deleted',
	'aat.error.generic': 'That did not work. Please try again'
};
