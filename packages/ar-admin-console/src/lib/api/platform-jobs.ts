/**
 * Jobs for Platform → Infrastructure → Jobs: the background work kept in `admin_jobs`
 * (`GET /api/admin/jobs`, a job, its result) and the installation-wide maintenance schedules
 * (`GET /api/admin/jobs/schedules`).
 *
 * Jobs belong to one tenant: every call names it. There is no list across tenants, and the API
 * neither retries nor cancels a job (a failed one is tried again by the scheduler until
 * `max_attempts`). The schedules are platform-wide and answer a platform administrator only.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { errorFromResponse } from './api-error';

export const JOB_STATUSES = [
	'pending',
	'processing',
	'completed',
	'partial_failure',
	'failed'
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** Counts are null where the API hides small numbers (Support Ops jobs). */
export interface JobProgress {
	total?: number | null;
	processed?: number | null;
	succeeded?: number | null;
	failed?: number | null;
	stage?: string;
}

/** A job as the Admin API returns it; times are ISO 8601. */
export interface AdminJob {
	job_id: string;
	type: string;
	status: JobStatus;
	progress: JobProgress | null;
	created_by: string;
	created_at: string | null;
	updated_at: string | null;
	started_at: string | null;
	completed_at: string | null;
	estimated_completion: string | null;
	next_run_at: string | null;
	attempts: number;
	max_attempts: number;
	/** Given up: no attempt is left. */
	dead_lettered_at: string | null;
	error_code?: string;
	error_message?: string;
	/** What the job was asked to do; on the single job only. */
	parameters?: Record<string, unknown>;
}

export interface JobFailure {
	row?: number;
	error_code: string;
	field?: string;
	message?: string;
}

export interface JobResult {
	job_id: string;
	summary: { total: number; succeeded: number; failed: number; skipped?: number } | null;
	failures: JobFailure[];
	/** The full result is kept as a file. */
	hasFile: boolean;
}

export interface JobQuery {
	status?: JobStatus;
	type?: string;
	cursor?: string;
	limit?: number;
}

export interface JobPage {
	jobs: AdminJob[];
	next: string | null;
}

export type ScheduleStatus = 'never_run' | 'running' | 'succeeded' | 'failed' | 'disabled';

/** One maintenance task; times are epoch milliseconds. */
export interface MaintenanceSchedule {
	id: string;
	/** The API's English name. */
	name: string;
	enabled: boolean;
	cron: string;
	status: ScheduleStatus;
	lastStartedAt: number | null;
	lastCompletedAt: number | null;
	nextRunAt: number | null;
	lastErrorCode: string | null;
}

export interface PlatformJobsClient {
	list(tenantId: string, query: JobQuery): Promise<JobPage>;
	get(tenantId: string, jobId: string): Promise<AdminJob>;
	/** Only for a job that is `completed` or `partial_failure`. */
	result(tenantId: string, jobId: string): Promise<JobResult>;
	schedules(): Promise<MaintenanceSchedule[]>;
}

export const JOBS_PAGE_SIZE = 50;

/** The query string of a list request, newest first. The filter's form is `key=value,…`. */
export function jobListParams(query: JobQuery): URLSearchParams {
	const params = new URLSearchParams({ limit: String(query.limit ?? JOBS_PAGE_SIZE) });
	if (query.cursor) params.set('cursor', query.cursor);
	const filter = [
		query.status ? `status=${query.status}` : '',
		query.type ? `job_type=${query.type}` : ''
	].filter(Boolean);
	if (filter.length) params.set('filter', filter.join(','));
	return params;
}

interface ListBody {
	data?: unknown;
	pagination?: { has_more?: boolean; next_cursor?: string };
}

export function jobPageFrom(body: ListBody): JobPage {
	const jobs = Array.isArray(body.data)
		? (body.data as AdminJob[]).filter((job) => job && typeof job.job_id === 'string')
		: [];
	const cursor = body.pagination?.next_cursor;
	return { jobs, next: body.pagination?.has_more && cursor ? cursor : null };
}

interface ResultBody {
	job_id?: string;
	summary?: JobResult['summary'];
	failures?: unknown;
	download_url?: string;
}

export function jobResultFrom(body: ResultBody): JobResult {
	return {
		job_id: body.job_id ?? '',
		summary: body.summary ?? null,
		failures: Array.isArray(body.failures) ? (body.failures as JobFailure[]) : [],
		hasFile: typeof body.download_url === 'string'
	};
}

async function read<T>(path: string, tenantId?: string): Promise<T> {
	const response = await adminFetch(`${API_BASE_URL}/api/admin/jobs${path}`, { tenantId });
	if (!response.ok) throw await errorFromResponse(response);
	return (await response.json()) as T;
}

export const httpPlatformJobs: PlatformJobsClient = {
	async list(tenantId, query) {
		return jobPageFrom(await read<ListBody>(`?${jobListParams(query)}`, tenantId));
	},
	get(tenantId, jobId) {
		return read<AdminJob>(`/${encodeURIComponent(jobId)}`, tenantId);
	},
	async result(tenantId, jobId) {
		return jobResultFrom(await read<ResultBody>(`/${encodeURIComponent(jobId)}/result`, tenantId));
	},
	async schedules() {
		const body = await read<{ schedules?: MaintenanceSchedule[] }>('/schedules');
		return Array.isArray(body.schedules) ? body.schedules : [];
	}
};
