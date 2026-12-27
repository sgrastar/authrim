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
	'stepUp.factor.passkey': 'one passkey verification',
	'stepUp.factor.second_factor':
		'one second-factor verification (security key, Keyring or authenticator app)',
	'stepUp.factorJoin': ' and ',
	'stepUp.confirm': 'Verify',
	'stepUp.level.L1': 'identity verification',
	'stepUp.level.L2': 'strong identity verification',
	'stepUp.level.L3': 'two-person approval',
	'stepUp.body': 'This operation needs {level}. It takes {factors}. Continue?',
	'stepUp.body.approvalNext':
		'This operation needs {level}. It takes {factors}. After that, another admin is asked to approve it. Continue?',
	'stepUp.body.approved':
		'Another admin has approved this operation. To carry it out, it takes {factors}. Continue?',
	'stepUp.approval.ask.title': 'Ask for approval',
	'stepUp.approval.ask.body':
		'This operation needs two-person approval. Another admin has to approve it before it can be carried out.',
	'stepUp.approval.ask.submit': 'Send request',
	'stepUp.approval.note': 'Note to the approver (optional)',
	'stepUp.approval.note.hint': 'Why you are doing this, for the approver to read.',
	'stepUp.approval.operation': 'Operation',
	'stepUp.approval.expires': 'Request expires',
	'stepUp.approval.decidedBy': 'Decided by',
	'stepUp.approval.waiting.title': 'Waiting for approval',
	'stepUp.approval.waiting.body':
		'You can close this and come back later. Run the same operation again to see where the request stands.',
	'stepUp.approval.waiting.body.keepOpen':
		'Keep this window open until the request is approved. If you close it, you will have to ask again.',
	'stepUp.approval.waiting.leave': 'Close and come back later',
	'stepUp.approval.withdraw': 'Cancel the request',
	'stepUp.approval.withdrawFailed': 'The request could not be cancelled.',
	'stepUp.approval.unread': 'The current state could not be checked. Trying again.',
	'stepUp.approval.continue': 'Continue',
	'stepUp.approval.denied.title': 'The request was rejected',
	'stepUp.approval.denied.body': 'The operation was not carried out.',
	'stepUp.approval.expired.title': 'The request expired',
	'stepUp.approval.expired.body':
		'Nobody approved it in time. Run the operation again to send a new request.',
	'stepUp.approval.cancelled.title': 'The request was cancelled',
	'stepUp.approval.cancelled.body': 'The operation was not carried out.',
	'stepUp.approval.used.title': 'This approval was already used',
	'stepUp.approval.used.body':
		'An approval works only once. To run the operation again, send a new request.',
	'stepUp.approval.stale.title': 'The approval can no longer be used',
	'stepUp.approval.stale.body':
		'The approver is no longer allowed to approve this, so the request was cancelled. Run the operation again to send a new one.',
	'stepUp.approval.limit.title': 'Too many open requests',
	'stepUp.approval.limit.body':
		'You have as many requests waiting as are allowed. Cancel one, or wait until one is decided.',
	'stepUp.approval.not_needed.title': 'No approval is needed now',
	'stepUp.approval.not_needed.body':
		'Two-person approval does not apply at the moment. The operation continues with your own verification only.',
	'stepUp.op.client.trust.activate': 'Turn on trust for an application',
	'stepUp.op.tenant.backup.export': 'Create a tenant backup',
	'stepUp.op.admin.account.suspend': 'Suspend an admin',
	'stepUp.op.admin.account.delete': 'Delete an admin',
	'stepUp.op.admin.role.grant': 'Give an admin a role',
	'stepUp.op.admin.role.revoke': 'Take a role away from an admin',
	'stepUp.op.admin.role.update': 'Reduce or delete an admin role',
	'stepUp.op.admin.role_assignment.shorten': 'Shorten or narrow an admin’s role',
	'stepUp.op.admin.email.update': 'Change an admin’s email address',
	'stepUp.op.admin_step_up.approval.decide': 'Approve another admin’s operation'
};
