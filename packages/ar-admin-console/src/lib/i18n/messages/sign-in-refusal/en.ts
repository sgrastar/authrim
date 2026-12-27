import type { jaSignInRefusal } from './ja';

const GENERAL =
	'This change was not applied. After it, nobody could sign in to the tenant, administrators included.';

export const enSignInRefusal: { [K in keyof typeof jaSignInRefusal]: string } = {
	'signInStop.general': GENERAL,
	'signInStop.unchecked':
		'This change was not applied, because it could not be checked whether people can still sign in after it. Please try again. If this keeps happening, contact whoever runs this environment.',
	'signInStop.passkeyOff': `${GENERAL} Passkeys must stay on for both sign-in and re-authentication.`,
	'signInStop.settingsInvalid': `${GENERAL} The sign-in method settings would be missing or not valid.`,
	'signInStop.unsupportedMethod': `${GENERAL} A sign-in method this environment does not support would be on, such as an authenticator app, a directory password or guest sign-in.`,
	'signInStop.externalProvider': `${GENERAL} An external provider would be on, but this environment has no connection to external providers. Whoever runs the environment sets it up.`,
	'signInStop.humanVerification': `${GENERAL} Bot protection would be required for sign-in, sign-up or re-authentication, and this environment does not support it.`,
	'signInStop.flowsOff': `${GENERAL} The feature that runs the sign-in service flow would be off.`,
	'signInStop.liteMode': `${GENERAL} The lite sign-in screens would be used, and this environment does not support them.`,
	'signInStop.registration': `${GENERAL} The sign-up page would open for prompt=create, and this environment does not support sign-up.`,
	'signInStop.refreshToken': `${GENERAL} Refresh tokens would last longer than this environment can keep them (400 days), or be renewed without a limit.`,
	'signInStop.par': `${GENERAL} PAR would be required (applying FAPI 2.0 requires it too), and sign-in in this environment does not support it.`,
	'signInStop.pageAddress': `${GENERAL} The sign-in page would be set to an address that is not the one of this environment.`,
	'signInStop.flowUnsupported': `${GENERAL} The sign-in service flow would have steps this environment cannot run, or no sign-in screen it can use.`,
	'signInStop.flowMissing': `${GENERAL} There would be no published service flow for sign-in.`,
	'signInStop.appUnavailable': `${GENERAL} The app the sign-in page uses (login-ui) would be missing, disabled or set up in a way that does not work.`,
	'signInStop.appChannel': `${GENERAL} The app the sign-in page uses (login-ui) could no longer be used from a browser.`,
	'signInStop.appOrigin': `${GENERAL} The app the sign-in page uses (login-ui) would no longer allow the address of the sign-in page.`,
	'signInStop.mapping': `${GENERAL} Something the attribute mapping of an app needs (such as the mapping set, the output source or a salt) would be missing or not usable.`
};
