import type { jaCredentialIssuance } from './ja';

export const enCredentialIssuance: Record<keyof typeof jaCredentialIssuance, string> = {
	'ci.page.desc':
		'Choose whether end users can be issued an identity credential, which roles can, and the weakest key storage a wallet may use. This does not affect issuing the administrator credential.',
	'ci.noAccess': 'You do not have permission to view the credential issuance settings.',
	'ci.loadFailed': 'The settings could not be loaded.',
	'ci.unreadable.title': 'The setting cannot be read',
	'ci.unreadable.body':
		'The stored setting cannot be read, so it cannot be changed here. Wait a moment and try again. If this continues, contact whoever operates the service.',
	'ci.readOnly':
		'You do not have permission to change these settings (admin:settings:write). You can only view them.',
	'ci.unset': 'Not saved yet. The defaults apply: issuance is off.',
	'ci.updated': 'Last changed',

	'ci.eu.title': 'Issuance to end users',
	'ci.eu.desc':
		'Lets a wallet app be issued an identity credential for the end user who is signed in.',
	'ci.eu.enable.label': 'Allow issuance to end users',
	'ci.eu.enable.desc': 'When on, end users who meet the conditions can be issued a credential.',
	'ci.eu.roles.label': 'Roles that can be issued',
	'ci.eu.roles.placeholder': 'Search by role name',
	'ci.eu.roles.hint':
		'Leave empty for no restriction: every user who meets the conditions can be issued. With roles chosen, only users who hold one of them can.',
	'ci.eu.roles.deleted': '{id} (deleted role)',
	'ci.eu.storage.label': 'Minimum key storage level',
	'ci.eu.storage.hint':
		'Only wallets that keep their key at this level or stronger are accepted. A lower level works with more wallets.',
	'ci.storage.basic': 'Basic (lowest)',
	'ci.storage.enhancedBasic': 'Enhanced-basic',
	'ci.storage.moderate': 'Moderate',
	'ci.storage.high': 'High (highest, default)',
	'ci.fapi.on.title': 'The FAPI setting is on',
	'ci.fapi.on.body':
		'While this tenant’s FAPI setting is on, wallet authentication is refused, so issuance to end users cannot be used even if it is enabled here. Turn the FAPI setting off to use it.',
	'ci.fapi.unknown':
		'While the tenant’s FAPI setting is on, wallet authentication is refused and issuance to end users cannot be used. Check the FAPI setting.',
	'ci.saved': 'The settings were saved.',
	'ci.err.conflict':
		'Another administrator changed the settings first. The latest settings were loaded again. Review them, then save again.',
	'ci.err.invalid': 'The settings are not valid. Check that none of the roles has been deleted.',
	'ci.err.forbidden': 'You do not have permission to change this setting.',
	'ci.disable.title': 'Turn off issuance to end users?',
	'ci.disable.body':
		'Turning it off revokes every end-user credential already issued by this tenant. Revocation runs within a few minutes and cannot be undone.',
	'ci.disable.confirm': 'Turn off and save',

	'ci.pre.title': 'Pre-authorized issuance',
	'ci.pre.desc':
		'The older way of issuing with an offer and a pre-authorized code. It is not HAIP.',
	'ci.pre.enable.label': 'Allow pre-authorized issuance',
	'ci.pre.enable.desc': 'Off by default. It is not HAIP, so turn it on only if you need it.',

	'ci.rv.title': 'Revoke by wallet type',
	'ci.rv.desc':
		'Revoke every end-user credential issued to one wallet app at once. Use it when a problem is found in that wallet.',
	'ci.rv.wallet.label': 'Wallet',
	'ci.rv.wallet.placeholder': 'Choose a wallet',
	'ci.rv.option': '{clientId} ({count} credentials)',
	'ci.rv.empty': 'No wallet holds an issued credential.',
	'ci.rv.button': 'Revoke all…',
	'ci.rv.confirm.title': 'Revoke the credentials of {clientId}?',
	'ci.rv.confirm.body':
		'This revokes the {count} credentials issued to this wallet. Revocation runs within a few minutes and cannot be undone.',
	'ci.rv.confirm.button': 'Revoke {count} credentials',
	'ci.rv.queued':
		'Revocation is queued. The {count} credentials are revoked by a job that runs about every 5 minutes.',
	'ci.rv.err.expired':
		'The confirmation expired, or the wallet was not found. The list was refreshed. Check the current count and try again.',
	'ci.saved.reloaded': 'The settings were saved. The latest settings were loaded again.',
	'ci.narrow.title': 'Narrow who can be issued?',
	'ci.narrow.body':
		'Users who no longer qualify will have their end-user credentials revoked. Revocation runs within a few minutes and cannot be undone.',
	'ci.narrow.confirm': 'Narrow and save',
	'ci.pre.off.title': 'Turn off pre-authorized issuance?',
	'ci.pre.off.body':
		'Once off, offers already issued this way and code exchanges in progress will be refused.',
	'ci.pre.off.confirm': 'Turn off and save',
	'ci.eu.roles.needRead':
		'Choosing roles needs permission to read roles (admin:roles:read). Roles already chosen can still be removed.'
};
