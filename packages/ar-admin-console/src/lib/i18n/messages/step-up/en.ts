/** The dialog that asks before a step-up. Spread into `../en.ts`. */
export const enStepUp = {
	'stepUp.register': 'Open registration',
	'stepUp.second_factor_missing.title': 'Register a second factor first',
	'stepUp.second_factor_missing.body':
		'No registered second factor is accepted for this operation. Register a security key, Keyring, or an allowed authenticator app in your profile security settings. Registration opens in a new tab. After registering, return here and try the operation again.',
	'stepUp.second_factor_unavailable.title': 'Could not check second-factor registration',
	'stepUp.second_factor_unavailable.body':
		'Additional verification was not started because registration could not be checked. Please try the operation again later.',
	'stepUp.title': 'Additional verification',
	'stepUp.body': 'This operation is {level}. It takes {factors}. Continue?',
	'stepUp.factor.passkey': 'one passkey verification',
	'stepUp.factor.second_factor':
		'one second-factor verification (security key, Keyring or authenticator app)',
	'stepUp.factorJoin': ' and ',
	'stepUp.confirm': 'Verify'
};
