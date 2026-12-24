/**
 * In-memory jobs for Storybook and tests. The list goes through the real client's query and
 * page decoding, with the API's filter and cursor rules (the cursor is an offset here).
 */
import { ApiError } from '../api-error';
import {
	jobListParams,
	jobPageFrom,
	type AdminJob,
	type JobResult,
	type MaintenanceSchedule,
	type PlatformJobsClient
} from '../platform-jobs';

export interface FakePlatformJobsOptions {
	/** Jobs per tenant ID; `acme` has the sample unless given. */
	jobs?: Record<string, AdminJob[]>;
	schedules?: MaintenanceSchedule[];
	/** Smaller pages than the page asks for, to show "load more". */
	pageSize?: number;
	/** Every call fails with this status. */
	fail?: 403 | 500;
	/** Pages after the first fail. */
	failMore?: boolean;
	hang?: boolean;
}

export const JOBS_NOW = Date.UTC(2026, 11, 20, 9, 0, 0);
const at = (minutesAgo: number) => new Date(JOBS_NOW - minutesAgo * 60_000).toISOString();

function job(values: Partial<AdminJob> & Pick<AdminJob, 'job_id' | 'type' | 'status'>): AdminJob {
	return {
		progress: null,
		created_by: 'adm_01hv8k2x9m',
		created_at: at(60),
		updated_at: at(50),
		started_at: at(59),
		completed_at: null,
		estimated_completion: null,
		next_run_at: null,
		attempts: 1,
		max_attempts: 3,
		dead_lettered_at: null,
		...values
	};
}

export function sampleJobs(): AdminJob[] {
	return [
		job({
			job_id: 'job_import_0005',
			type: 'users/import',
			status: 'processing',
			progress: { total: 1200, processed: 480, succeeded: 478, failed: 2 },
			created_at: at(6),
			updated_at: at(1),
			started_at: at(5),
			estimated_completion: at(-8)
		}),
		job({
			job_id: 'job_report_0004',
			type: 'reports/generate',
			status: 'pending',
			created_at: at(9),
			updated_at: at(9),
			started_at: null,
			attempts: 0
		}),
		job({
			job_id: 'job_bulk_0003',
			type: 'users/bulk-update',
			status: 'partial_failure',
			progress: { total: 40, processed: 40, succeeded: 38, failed: 2 },
			created_at: at(180),
			updated_at: at(171),
			started_at: at(179),
			completed_at: at(171),
			parameters: { fields: { status: 'suspended' }, dry_run: false }
		}),
		job({
			job_id: 'job_export_0002',
			type: 'tenant-database/export',
			status: 'failed',
			progress: { stage: 'export_tables' },
			created_at: at(1500),
			updated_at: at(1440),
			started_at: at(1499),
			attempts: 3,
			dead_lettered_at: at(1440),
			error_code: 'artifact_storage_unavailable',
			error_message: 'The artifact could not be written'
		}),
		job({
			job_id: 'job_other_0001',
			type: 'example/not-known-yet',
			status: 'completed',
			created_at: at(3000),
			updated_at: at(2990),
			started_at: at(2999),
			completed_at: at(2990)
		})
	];
}

export function sampleSchedules(): MaintenanceSchedule[] {
	const task = (values: Partial<MaintenanceSchedule> & { id: string; name: string }) => ({
		enabled: true,
		cron: '0 */6 * * *',
		status: 'succeeded' as const,
		lastStartedAt: JOBS_NOW - 3 * 3_600_000,
		lastCompletedAt: JOBS_NOW - 3 * 3_600_000 + 40_000,
		nextRunAt: JOBS_NOW + 3 * 3_600_000,
		lastErrorCode: null,
		...values
	});
	return [
		task({ id: 'r2_import_artifact_cleanup', name: 'Import artifact cleanup' }),
		task({
			id: 'object_artifact_cleanup',
			name: 'Object artifact cleanup',
			status: 'failed',
			lastErrorCode: 'object_delete_partial_failure'
		}),
		task({
			id: 'log_archive_cold_transfer',
			name: 'Hot to cold log archive transfer and cold clean-up',
			enabled: false,
			status: 'disabled',
			lastStartedAt: null,
			lastCompletedAt: null,
			nextRunAt: null
		}),
		task({
			id: 'a_task_added_later',
			name: 'A task added later',
			status: 'never_run',
			lastStartedAt: null,
			lastCompletedAt: null
		})
	];
}

const RESULT: JobResult = {
	job_id: 'job_bulk_0003',
	summary: { total: 40, succeeded: 38, failed: 2 },
	failures: [
		{ row: 7, error_code: 'internal_error', message: 'The account changed meanwhile' },
		{ row: 19, error_code: 'missing_required', field: 'status' }
	],
	hasFile: true
};

export function createFakePlatformJobs(options: FakePlatformJobsOptions = {}): PlatformJobsClient {
	const jobs: Record<string, AdminJob[]> = options.jobs ?? { acme: sampleJobs() };
	const enter = async () => {
		if (options.hang) await new Promise(() => {});
		if (options.fail) throw new ApiError(options.fail, '', 'Refused');
	};
	const find = (tenantId: string, jobId: string) => {
		const found = jobs[tenantId]?.find((item) => item.job_id === jobId);
		if (!found) throw new ApiError(404, 'AR120006', 'Not found', { message: 'Not found' });
		return found;
	};
	return {
		async list(tenantId, query) {
			await enter();
			const params = jobListParams(query);
			const offset = Number(params.get('cursor') ?? 0);
			if (offset && options.failMore) throw new ApiError(500, '', 'Refused');
			const filter = new Map(
				(params.get('filter') ?? '')
					.split(',')
					.filter(Boolean)
					.map((pair) => pair.split('=') as [string, string])
			);
			const matching = (jobs[tenantId] ?? []).filter(
				(item) =>
					(!filter.has('status') || item.status === filter.get('status')) &&
					(!filter.has('job_type') || item.type === filter.get('job_type'))
			);
			const end = offset + (options.pageSize ?? Number(params.get('limit')));
			return jobPageFrom({
				data: matching.slice(offset, end).map((item) => ({ ...item, parameters: undefined })),
				pagination: {
					has_more: end < matching.length,
					...(end < matching.length ? { next_cursor: String(end) } : {})
				}
			});
		},
		async get(tenantId, jobId) {
			await enter();
			return find(tenantId, jobId);
		},
		async result(tenantId, jobId) {
			await enter();
			const { status } = find(tenantId, jobId);
			if (status !== 'completed' && status !== 'partial_failure') {
				throw new ApiError(400, 'result_not_available', 'Not available');
			}
			return status === 'partial_failure'
				? { ...RESULT, job_id: jobId }
				: { job_id: jobId, summary: null, failures: [], hasFile: false };
		},
		async schedules() {
			await enter();
			return options.schedules ?? sampleSchedules();
		}
	};
}
