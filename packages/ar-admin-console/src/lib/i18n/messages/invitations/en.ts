import type { jaInvitations } from './ja';

export const enInvitations: Record<keyof typeof jaInvitations, string> = {
	'inv.create': 'Create invitation',
	'inv.desc':
		'Links for signing up to this tenant as an end user. Invitations of administrators are not included.',
	'inv.cut': 'Only the newest 100 are shown.',
	'inv.noMatch': 'No invitations in this state',
	'inv.filter.all': 'All',
	'inv.cancel.body':
		'The invitation link stops working and the invitation disappears from the list. This cannot be undone.',
	'inv.new.title': 'Create a sign-up invitation',
	'inv.new.submit': 'Create',
	'inv.new.email': 'E-mail address (optional)',
	'inv.new.emailHint':
		'An invitation is mailed to this address. Left empty, anyone with the link can use it.',
	'inv.new.emailOff': 'Admin-sent e-mail is off in this environment, so only a link is made.',
	'inv.new.emailInvalid': 'Check the form of the e-mail address.',
	'inv.new.role': 'Role (optional)',
	'inv.new.noRole': 'None',
	'inv.new.roleHint': 'Given to the account that registers.',
	'inv.new.group': 'Group (optional)',
	'inv.new.expires': 'Valid for',
	'inv.new.days': 'Days: {days}',
	'inv.new.unlimited': 'No limit on uses',
	'inv.new.unlimitedBody': 'It works any number of times until it expires.',
	'inv.new.uses': 'Number of uses',
	'inv.new.usesInvalid': 'Enter a whole number from 1 to 1000.',
	'inv.done.title': 'Invitation created',
	'inv.done.once': 'This link is shown only now. Copy it before you close.',
	'inv.done.copy': 'invitation link',
	'inv.done.mailed': 'The invitation is being mailed to {email}.',
	'inv.done.notMailed': 'The invitation could not be mailed to {email}. Pass the link on yourself.',
	'inv.error.cancelled': 'Nothing was created: the identity check was cancelled.',
	'inv.error.mailOff': 'Admin-sent e-mail is off. Leave the address empty.',
	'inv.error.role': 'This role cannot be given by an invitation. Choose another.',
	'inv.error.group': 'This group is not active. Choose another.',
	'inv.error.forbidden': 'You are not allowed to give this role or group.',
	'inv.error.invalid': 'Check what you entered.',
	'inv.error.generic': 'The invitation could not be created. Check the list, then try again.'
};
