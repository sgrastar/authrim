/**
 * How the jobs pages name what they show: the console's words where it has them, otherwise the
 * API's own code or name, so a kind of job added later still shows.
 */
import {
	JOB_STATUSES,
	type AdminJob,
	type JobStatus,
	type MaintenanceSchedule,
	type ScheduleStatus
} from '#lib/api/platform-jobs.js';
import type { MessageKey } from '#lib/i18n/messages/ja.js';

type HasMessage = (key: string) => boolean;
type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

/** The kinds the list can be narrowed to: those the API keeps as jobs today. */
export const JOB_KINDS = [
	'users/import',
	'users/bulk-update',
	'users/session-end-logout',
	'reports/generate',
	'support-ops/cohort-snapshot',
	'support-ops/action-execute',
	'tenants/delete',
	'tenants/lifecycle-validation',
	'tenant-database/export',
	'tenant-database/restore-dry-run',
	'tenant-database/purge-backup',
	'tenant-database/health-check',
	'tenant-database/reconciliation',
	'tenant-discovery/reindex'
] as const;

export const JOB_STATUS_TONE: Record<JobStatus, Tone> = {
	pending: 'neutral',
	processing: 'info',
	completed: 'success',
	partial_failure: 'warning',
	failed: 'danger'
};

export const SCHEDULE_STATUS_TONE: Record<ScheduleStatus, Tone> = {
	never_run: 'neutral',
	running: 'info',
	succeeded: 'success',
	failed: 'danger',
	disabled: 'neutral'
};

export function isJobStatus(value: string): value is JobStatus {
	return (JOB_STATUSES as readonly string[]).includes(value);
}

export function jobKindKey(type: string, hasMessage: HasMessage): MessageKey | null {
	const key = `pinf.jobs.kind.${type}`;
	return hasMessage(key) ? (key as MessageKey) : null;
}

export function scheduleNameKey(
	task: Pick<MaintenanceSchedule, 'id'>,
	hasMessage: HasMessage
): MessageKey | null {
	const key = `pinf.sched.task.${task.id}`;
	return hasMessage(key) ? (key as MessageKey) : null;
}

/** Processed of total, or null when the job counts nothing or the API hides the numbers. */
export function jobCounts(
	job: Pick<AdminJob, 'progress'>
): { processed: number; total: number; percent: number } | null {
	const total = job.progress?.total;
	const processed = job.progress?.processed;
	if (typeof total !== 'number' || typeof processed !== 'number' || total <= 0) return null;
	return { processed, total, percent: Math.min(100, Math.floor((processed / total) * 100)) };
}

export const hasJobResult = (job: Pick<AdminJob, 'status'>): boolean =>
	job.status === 'completed' || job.status === 'partial_failure';
