/** What the backup pages show and allow, worked out from the operation and the permissions. */
import { hasPermission, type AdminAccess } from '#lib/access/access.js';
import { StepUpCancelledError } from '#lib/api/admin-step-up.js';
import { ApiError } from '#lib/api/api-error.js';
import {
	BACKUP_PASSPHRASE_MAX,
	BACKUP_PASSPHRASE_MIN,
	BACKUP_STATES,
	isStoppableExport,
	type BackupLogPeriod,
	type BackupOperation,
	type BackupOperationDetail,
	type BackupSelection,
	type BackupState
} from '#lib/api/platform-backup.js';
import type { MessageKey } from '#lib/i18n/messages/ja.js';

type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

export interface BackupAccess {
	read: boolean;
	/** Holds the export permission: what downloading a backup takes. */
	export: boolean;
	/** Start and stop an export. */
	start: boolean;
	/** Work with backups that include the sensitive details of logs. */
	sensitive: boolean;
}

/**
 * The API's own rules: every write needs `manage`, the download (a read) does not. An export
 * needs its own permission either way, and one with sensitive log details that permission too.
 */
export function backupAccess(access: AdminAccess): BackupAccess {
	const read = hasPermission(access, 'admin:backups:read');
	const canExport = read && hasPermission(access, 'admin:backups:export');
	return {
		read,
		export: canExport,
		start: canExport && hasPermission(access, 'admin:backups:manage'),
		sensitive: read && hasPermission(access, 'admin:backups:sensitive')
	};
}

type Chosen = Pick<BackupOperationDetail, 'kind' | 'selection'>;

const allowsSelection = (can: BackupAccess, { selection }: Chosen): boolean =>
	!selection.logs.sensitive || can.sensitive;

export const canDownload = (can: BackupAccess, operation: Chosen): boolean =>
	can.export && operation.kind === 'export' && allowsSelection(can, operation);

/** Only an export: stopping a restore can discard the restored tenant. */
export const canStop = (
	can: BackupAccess,
	operation: Chosen & Pick<BackupOperation, 'state'>
): boolean => can.start && isStoppableExport(operation) && allowsSelection(can, operation);

export const BACKUP_STATE_TONE: Record<BackupState, Tone> = {
	queued: 'neutral',
	running: 'info',
	waiting: 'warning',
	ready: 'info',
	completed: 'success',
	failed: 'danger',
	cancelling: 'warning',
	cancelled: 'neutral'
};

export const isBackupState = (value: string): value is BackupState =>
	(BACKUP_STATES as readonly string[]).includes(value);

export const LOG_PERIODS: readonly BackupLogPeriod[] = [7, 30, 90, 'all'];

/** Everything a restore needs; the sensitive log details are a decision of their own. */
export const defaultSelection = (): BackupSelection => ({
	settings: true,
	users: true,
	admin: true,
	artifacts: true,
	logs: { audit: true, other: false, sensitive: false, period: 30 }
});

/** The parts of a selection by name, for the form and the detail page alike. */
export function selectedParts(selection: BackupSelection): MessageKey[] {
	const parts: [boolean, MessageKey][] = [
		[selection.settings, 'pinf.bk.part.settings'],
		[selection.users, 'pinf.bk.part.users'],
		[selection.admin, 'pinf.bk.part.admin'],
		[selection.artifacts, 'pinf.bk.part.artifacts'],
		[selection.logs.audit, 'pinf.bk.part.audit'],
		[selection.logs.other, 'pinf.bk.part.other'],
		[selection.logs.sensitive, 'pinf.bk.part.sensitive']
	];
	return parts.filter(([chosen]) => chosen).map(([, key]) => key);
}

export const includesLogs = ({ logs }: BackupSelection): boolean =>
	logs.audit || logs.other || logs.sensitive;

export type PassphraseProblem = 'length' | 'mismatch' | null;

export function passphraseProblem(passphrase: string, again: string): PassphraseProblem {
	if (passphrase.length < BACKUP_PASSPHRASE_MIN || passphrase.length > BACKUP_PASSPHRASE_MAX) {
		return 'length';
	}
	return passphrase === again ? null : 'mismatch';
}

/** Why a write or a download did not go through, in the page's words. */
export function backupErrorKey(error: unknown): MessageKey {
	if (error instanceof StepUpCancelledError) return 'pinf.bk.error.cancelled';
	if (error instanceof ApiError) {
		if (error.forbidden) return 'pinf.bk.error.forbidden';
		if (error.status === 409) return 'pinf.bk.error.conflict';
		if (error.status === 503) return 'pinf.bk.error.unavailable';
	}
	return 'pinf.bk.error.generic';
}
