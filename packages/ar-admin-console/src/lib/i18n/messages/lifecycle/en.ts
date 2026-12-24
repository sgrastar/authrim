import type { jaLifecycle } from './ja';

export const enLifecycle: Record<keyof typeof jaLifecycle, string> = {
	'set.section.guests': 'Guest accounts',
	'set.section.guests.desc': 'How guests are deleted and how they become full accounts.',
	'set.section.unfinishedSignups': 'Unfinished sign-ups',
	'set.section.unfinishedSignups.desc':
		'What happens to the accounts of sign-ups that were never finished.',
	'set.section.unfinishedSignups.advanced':
		'How many are deleted per maintenance run, and for how long',
	'set.section.deletedAccounts': 'Deleted accounts',
	'set.section.deletedAccounts.desc':
		'The record kept of a deletion, and whether the same email address may register again.',
	'lc.guests.title': 'Guest account list',
	'lc.guests.count': 'Accounts: {n}',
	'lc.guests.countMore': 'Showing {n} accounts; there are more',
	'lc.guests.empty': 'No guest accounts',
	'lc.guests.more': 'Load more',
	'lc.guests.moreFailed': 'The next accounts could not be loaded. Please try again.',
	'lc.refresh': 'Reload',
	'lc.col.account': 'Account ID',
	'lc.col.status': 'Status',
	'lc.col.created': 'Created',
	'lc.col.age': 'Age',
	'lc.col.due': 'Deletion date',
	'lc.col.dueNow': 'Current deletion date',
	'lc.col.dueAfter': 'Deletion date after applying',
	'lc.age': 'Days: {n}',
	'lc.due.none': 'None',
	'lc.due.passed': 'Past due',
	'lc.retrying': 'Retrying deletion',
	'lc.phase.active': 'Guest',
	'lc.phase.upgrading': 'Upgrading',
	'lc.phase.registered': 'Registered',
	'lc.phase.deleting': 'Deleting',
	'lc.phase.deleted': 'Deleted',
	'lc.retention.title': 'Apply the deletion setting to existing guests',
	'lc.retention.desc':
		'The deletion setting below covers new guests only. Preview what it means for existing guests, then apply it.',
	'lc.retention.unsaved': 'There are unsaved changes. Save them before previewing.',
	'lc.retention.preview': 'Preview',
	'lc.retention.again': 'Preview from the start',
	'lc.retention.nextPage': 'Preview the next 100',
	'lc.retention.apply': 'Apply',
	'lc.retention.close': 'Close',
	'lc.retention.setting': 'Saved setting',
	'lc.retention.off': 'Automatic deletion is off',
	'lc.retention.days': 'Deleted {n} days after creation',
	'lc.retention.changed': 'Dates that change',
	'lc.retention.dueNow': 'Already past due',
	'lc.retention.none': 'There are no guests to apply it to.',
	'lc.retention.cannotApply': 'Applying needs permission to change these settings.',
	'lc.retention.done':
		'Applied. Changed: {applied}. Unchanged: {unchanged}. Skipped because the account changed: {skipped}.',
	'lc.retention.expired':
		'This preview can no longer be used (15 minutes passed or the setting changed). Preview again.',
	'lc.retention.previewFailed': 'The preview could not be made. Please try again.',
	'lc.retention.applyFailed':
		'Applying may have stopped part way. You can apply the same preview again.',
	'lc.confirm.deleteTitle': 'Set deletion dates?',
	'lc.confirm.deleteNowBody':
		'Guests whose deletion date changes: {n}. Already past that date and deleted by the next maintenance run: {due}. A deleted account cannot be restored.',
	'lc.confirm.deleteBody':
		'Guests whose deletion date changes: {n}. When the date comes, maintenance deletes the account, and it cannot be restored.',
	'lc.confirm.keepTitle': 'Remove deletion dates?',
	'lc.confirm.keepBody': 'Guests whose deletion date is removed: {n}. No account is deleted.',
	'set.k.account-lifecycle.guest.deletion_enabled': 'Delete guest accounts automatically',
	'set.k.account-lifecycle.guest.deletion_enabled.desc':
		'Covers guests created after this is turned on. Existing accounts are not deleted.',
	'set.k.account-lifecycle.guest.deletion_after_days': 'Days until a guest is deleted',
	'set.k.account-lifecycle.guest.deletion_after_days.desc':
		'Counted from the day the account was created, not last used.',
	'set.k.account-lifecycle.guest.upgrade_enabled': 'Let guests become full accounts',
	'set.k.account-lifecycle.guest.upgrade_enabled.desc':
		'Lets a guest add a sign-in method and keep the same account.',
	'set.k.account-lifecycle.guest.upgrade_hold_minutes':
		'How long deletion waits while a guest is upgrading (minutes)',
	'set.k.account-lifecycle.registration.cleanup_enabled': 'Delete unfinished sign-ups',
	'set.k.account-lifecycle.registration.cleanup_enabled.desc':
		'Deletes the accounts of abandoned sign-ups once their time is up (every 6 hours).',
	'set.k.account-lifecycle.registration.pending_ttl_hours':
		'Hours until an unfinished sign-up is deleted',
	'set.k.account-lifecycle.registration.pending_ttl_hours.desc':
		'Once deleted, the same email address can sign up again.',
	'set.k.account-lifecycle.registration.cleanup_max_per_run':
		'Most unfinished sign-ups deleted per run',
	'set.k.account-lifecycle.registration.cleanup_time_budget_seconds':
		'Time spent deleting unfinished sign-ups per run (seconds)',
	'set.k.account-lifecycle.deletion.tombstone_retention_days':
		'Days the record of a deleted account is kept',
	'set.k.account-lifecycle.deletion.tombstone_retention_days.desc':
		'The record says when, by whom and why. Applies to accounts deleted after the change.',
	'set.k.account-lifecycle.deletion.block_reregistration':
		'Refuse new accounts for deleted email addresses',
	'set.k.account-lifecycle.deletion.block_reregistration.desc':
		'While the deletion record is kept, neither the person nor an administrator can create an account with the same address. The refusal does not say that the account was deleted.'
};
