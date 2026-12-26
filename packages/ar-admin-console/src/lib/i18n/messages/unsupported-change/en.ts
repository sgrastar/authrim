import type { jaUnsupportedChange } from './ja';

export const enUnsupportedChange: { [K in keyof typeof jaUnsupportedChange]: string } = {
	'unsupportedChange.humanVerification':
		'Nothing was saved. The bot protection settings cannot be changed in this environment. Put them back as they were, then save again.',
	'unsupportedChange.userCustomFields':
		'Nothing was saved. Custom user attributes cannot be saved in this environment. While the tenant has active custom attributes, the other details of its users cannot be edited either.',
	'unsupportedChange.userEmail':
		'Nothing was saved. The email address of an existing user cannot be changed in this environment. Put it back as it was, then save again.',
	'unsupportedChange.userType':
		'Nothing was saved. The type of a user cannot be chosen or changed in this environment.'
};
