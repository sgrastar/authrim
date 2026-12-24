/** In-memory tenant backups for Storybook and tests; what is started or stopped changes the list. */
import { ApiError } from '../api-error';
import {
	isStoppableExport,
	stopRefused,
	type BackupOperation,
	type BackupOperationDetail,
	type BackupSelection,
	type PlatformBackupClient
} from '../platform-backup';

export interface FakePlatformBackupOptions {
	/** Per tenant ID; `acme` has the sample unless given. */
	operations?: Record<string, BackupOperationDetail[]>;
	/** Reads fail with this status. */
	fail?: 403 | 500 | 503;
	/** Writes and downloads fail with this status and code. */
	failWrite?: { status: number; code: string };
	hang?: boolean;
}

export const BACKUP_NOW = Date.UTC(2026, 11, 20, 9, 0, 0);
const HOUR = 3_600_000;

const SELECTION: BackupSelection = {
	settings: true,
	users: true,
	admin: false,
	artifacts: true,
	logs: { audit: true, other: false, sensitive: false, period: 30 }
};

export function sampleBackup(
	values: Partial<BackupOperationDetail> & Pick<BackupOperationDetail, 'id' | 'kind' | 'state'>
): BackupOperationDetail {
	return {
		phase: 'prepare',
		revision: 4,
		createdAt: BACKUP_NOW - 5 * HOUR,
		updatedAt: BACKUP_NOW - 4 * HOUR,
		lastErrorCode: null,
		failureReason: null,
		selection: SELECTION,
		publication: null,
		adminMapping: null,
		heldRecords: [],
		progress: null,
		preview: null,
		discard: null,
		...values
	};
}

export function sampleBackups(): BackupOperationDetail[] {
	return [
		sampleBackup({
			id: 'tenant-backup-05running',
			kind: 'export',
			state: 'running',
			phase: 'export_artifact',
			createdAt: BACKUP_NOW - HOUR / 4,
			updatedAt: BACKUP_NOW - HOUR / 60
		}),
		sampleBackup({
			id: 'tenant-backup-04done',
			kind: 'export',
			state: 'completed',
			phase: 'export_complete',
			publication: { expiresAt: BACKUP_NOW + 20 * HOUR, downloadAvailable: true }
		}),
		sampleBackup({
			id: 'tenant-backup-03restore',
			kind: 'import',
			state: 'waiting',
			phase: 'await_restore_approval',
			createdAt: BACKUP_NOW - 30 * HOUR,
			updatedAt: BACKUP_NOW - 29 * HOUR,
			progress: { registered: 120, nonEmpty: 48, bytes: 7_340_032, rows: 15_320 },
			preview: {
				datasetCount: 48,
				recordCount: 15_320,
				blockers: [{ code: 'external_prerequisite_unresolved', subjectId: 'email-provider' }],
				canApprove: false
			},
			adminMapping: { state: 'open', sourceCount: 4, mappedCount: 1, complete: false },
			heldRecords: [{ datasetId: 'core.webhook_outbox', reason: 'delivery_paused', count: 12 }]
		}),
		sampleBackup({
			id: 'tenant-backup-02failed',
			kind: 'export',
			state: 'failed',
			phase: 'verify_artifact',
			createdAt: BACKUP_NOW - 50 * HOUR,
			updatedAt: BACKUP_NOW - 49 * HOUR,
			lastErrorCode: 'backup_artifact_verification_failed',
			failureReason: 'checksum mismatch'
		})
	];
}

const summaryOf = (item: BackupOperationDetail): BackupOperation => ({
	id: item.id,
	kind: item.kind,
	state: item.state,
	phase: item.phase,
	revision: item.revision,
	createdAt: item.createdAt,
	updatedAt: item.updatedAt,
	lastErrorCode: item.lastErrorCode,
	failureReason: item.failureReason
});

export function createFakePlatformBackup(
	options: FakePlatformBackupOptions = {}
): PlatformBackupClient {
	const operations: Record<string, BackupOperationDetail[]> = options.operations ?? {
		acme: sampleBackups()
	};
	const enter = async () => {
		if (options.hang) await new Promise(() => {});
		if (options.fail) throw new ApiError(options.fail, 'backup_status_unavailable', 'Refused');
	};
	const enterWrite = () => {
		if (options.failWrite) {
			const { status, code } = options.failWrite;
			throw new ApiError(status, code, 'Refused', { error: code });
		}
	};
	const find = (tenantId: string, id: string) => {
		const found = operations[tenantId]?.find((item) => item.id === id);
		if (!found) {
			throw new ApiError(404, 'backup_operation_not_found', 'Not found', {
				error: 'backup_operation_not_found'
			});
		}
		return found;
	};
	return {
		async list(tenantId) {
			await enter();
			return (operations[tenantId] ?? []).map(summaryOf);
		},
		async get(tenantId, id) {
			await enter();
			return structuredClone(find(tenantId, id));
		},
		async startExport(tenantId, selection) {
			enterWrite();
			operations[tenantId] = [
				sampleBackup({
					id: `tenant-backup-new${(operations[tenantId] ?? []).length}`,
					kind: 'export',
					state: 'queued',
					selection: structuredClone(selection),
					createdAt: BACKUP_NOW,
					updatedAt: BACKUP_NOW
				}),
				...(operations[tenantId] ?? [])
			];
		},
		async stopExport(tenantId, id) {
			enterWrite();
			const found = find(tenantId, id);
			if (!isStoppableExport(found)) throw stopRefused();
			Object.assign(found, { state: 'cancelling', phase: 'cleanup' });
		},
		async download(tenantId, id) {
			enterWrite();
			find(tenantId, id);
			return true;
		}
	};
}
