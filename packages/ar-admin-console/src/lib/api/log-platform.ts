/**
 * Monitoring → Log platform: one read that says whether the log platform is healthy
 * (`GET /api/admin/admin-logging/platform-status`, `admin:admin_logging:overview:read`) and the
 * one safe action on it, the automatic repair of the chunk catalog
 * (`POST /api/admin/admin-logging/catalog-repairs/apply-safe`, `admin:admin_logging:repair:run`).
 *
 * The status never answers 503: a broken archive is what the page is for. Whether the ordinary
 * log read path works is inside it (`archive.read_probe`), with the reason when it does not.
 * The table's own statistics are shared by every tenant, so the API hands them only to a
 * platform caller; a tenant administrator gets `archive.table: null`.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { stepUpHeaders, withStepUp } from './admin-step-up';
import { errorFromResponse } from './api-error';

export type LogArchiveMode = 'pipeline' | 'scheduled';
export type LogReadConsistency = 'eventual' | 'snapshot' | 'local_hot_only';

export interface LogPlatformSnapshot {
	id: string;
	/** Epoch milliseconds. */
	committed_at: number;
	/** `append`, `replace` (a compaction), … or null when the snapshot has no summary. */
	operation: string | null;
	total_data_files: number | null;
	total_records: number | null;
}

export interface LogPlatformReadProbe {
	/** A 24-hour read of the admin audit log through the ordinary read path completed. */
	ok: boolean;
	/** The `log_query_incomplete` reason when it did not. */
	reason: string | null;
	has_archive: boolean;
	coverage: {
		consistency: LogReadConsistency;
		pending_deliveries: number | null;
		complete: boolean;
	} | null;
}

export interface LogPlatformArchive {
	configured: boolean;
	configuration_error: string | null;
	mode: LogArchiveMode | null;
	generation: string | null;
	activated_at: number | null;
	local_staging_only: boolean;
	/** Scheduled mode: how often an export is due, in minutes. */
	export_interval_minutes: number | null;
	reachable: boolean;
	reachability_error: string | null;
	/** Platform callers only. */
	table: {
		uuid: string;
		snapshot_count: number;
		current_snapshot: LogPlatformSnapshot | null;
		last_compaction_at: number | null;
	} | null;
	/** Platform callers only; a heuristic, `read_probe` is the real answer. */
	table_size_hint: { max_files: number; data_files_over_limit: boolean } | null;
	/**
	 * Platform callers only: which engine reads the archive for the admin log screens, where
	 * that setting comes from, and whether this deployment carries the R2 SQL read token
	 * (never its value).
	 */
	query_engine: {
		selected: 'current' | 'r2_sql';
		source: 'kv' | 'env' | 'default';
		r2_sql_token_bound: boolean;
	} | null;
	/**
	 * Platform callers only: how many data manifests the hot table lists (a current-engine read
	 * opens each one), the count above which the maintenance folds them, and when it last did.
	 * Null when the table or the bucket cannot be read.
	 */
	hot_manifests: {
		data_manifests: number;
		rewrite_threshold: number;
		last_rewrite_at: number | null;
	} | null;
	read_probe: LogPlatformReadProbe;
}

export interface LogPlatformDelivery {
	/** Records of the 24-hour window by how far they got; `ingested` = confirmed in the archive. */
	recent: { prepared: number; published: number; aborted: number; ingested: number };
	/** When the Pipeline stream last acknowledged a record of this scope (pipeline mode); not yet a commit. */
	last_ingested_at: number | null;
	/** When the oldest publication still being sealed was created (either mode). */
	oldest_prepared_at: number | null;
	/**
	 * `pending` includes intents still `preparing` that a publication or a write in flight owns;
	 * `orphaned` are the `preparing` intents a dead writer (or a rolled-back batch) left with no
	 * publication for over an hour: never delivered, alarming until the reclaim acknowledges
	 * them; `abandoned` are the acknowledged ones (recorded as never committed, kept for their
	 * producer, retired at retention).
	 */
	outbox: {
		pending: number;
		queued: number;
		oldest_pending_at: number | null;
		orphaned: number;
		oldest_orphaned_at: number | null;
		abandoned: number;
		last_error_code: string | null;
	} | null;
	export: {
		last_state: string | null;
		last_error_code: string | null;
		updated_at: number | null;
		/** The newest batch that failed and is not done yet. */
		active_failure: { batch_id: string; error_code: string; updated_at: number } | null;
		/** When the oldest batch that is not done yet was created. */
		oldest_unfinished_at: number | null;
		/** Since when the oldest export-eligible record (past D1 retention) has waited for a batch. */
		oldest_eligible_since: number | null;
		watermark: { snapshot_id: string; minimum_sequence_number: number; updated_at: number } | null;
	} | null;
}

export interface LogPlatformCoverage {
	covered: number;
	gap_detected: number;
	acknowledged: number;
	ignored: number;
	last_checked_at: number | null;
}

export interface LogPlatformChunkCatalog {
	scan_limit: number;
	sampled_repair_findings: number;
	sampled_sensitive_detail_findings: number;
	sensitive_detail_index: {
		store: string;
		indexed_objects: number | null;
		error: 'index_table_missing' | 'index_unavailable' | null;
	}[];
}

export interface LogPlatformLane {
	lane: string;
	status: string;
	total: number;
}

/** The status, as the Admin API returns it (`item` of the detail envelope). */
export interface LogPlatformStatus {
	generated_at: number;
	window_start_at: number;
	archive: LogPlatformArchive;
	delivery: LogPlatformDelivery;
	audit_coverage: LogPlatformCoverage;
	chunk_catalog: LogPlatformChunkCatalog;
	delivery_lanes: LogPlatformLane[];
}

/** What the safe repair did (`item` of the action envelope). */
export interface SafeRepairResult {
	checked_at: number;
	finding_count: number;
	applied_count: number;
	skipped_count: number;
}

/** What the orphaned-intent reclaim did (`result` of the action envelope). */
export interface ReclaimIntentsResult {
	/** False when another run held the lease: nothing was changed. */
	leased: boolean;
	/** Acknowledged on this run. */
	abandoned: number;
	/** Acknowledged earlier and past retention: envelope retired. */
	retired: number;
	retained: number;
	failed: number;
}

export interface LogPlatformClient {
	status(signal?: AbortSignal): Promise<LogPlatformStatus>;
	/**
	 * Runs the orphaned-intent reclaim now instead of waiting for the next maintenance tick: the
	 * orphans are acknowledged (recorded as never committed, reported, no longer counted as
	 * waiting). A tenant administrator reclaims their tenant's intents only.
	 */
	reclaimIntents(): Promise<ReclaimIntentsResult>;
	/**
	 * Applies every finding the detector marks safe, scanning as many catalog rows as the status
	 * did (`scan_limit`) so the action reaches what the page showed; the server may ask for a
	 * step-up first.
	 */
	applySafeRepairs(scanLimit: number): Promise<SafeRepairResult>;
}

const BASE = `${API_BASE_URL}/api/admin/admin-logging`;

export const httpLogPlatform: LogPlatformClient = {
	async status(signal) {
		const response = await adminFetch(`${BASE}/platform-status`, { signal });
		if (!response.ok) throw await errorFromResponse(response);
		const body = (await response.json()) as { item: LogPlatformStatus };
		return body.item;
	},
	reclaimIntents() {
		return withStepUp(async (receipt) => {
			const response = await adminFetch(`${BASE}/delivery/reclaim-intents`, {
				method: 'POST',
				headers: stepUpHeaders(receipt),
				body: JSON.stringify({}),
				includeJsonContentType: true
			});
			if (!response.ok) throw await errorFromResponse(response);
			const body = (await response.json()) as { result: ReclaimIntentsResult };
			return body.result;
		});
	},
	applySafeRepairs(scanLimit) {
		return withStepUp(async (receipt) => {
			const response = await adminFetch(`${BASE}/catalog-repairs/apply-safe`, {
				method: 'POST',
				headers: stepUpHeaders(receipt),
				body: JSON.stringify({ limit: scanLimit }),
				includeJsonContentType: true
			});
			if (!response.ok) throw await errorFromResponse(response);
			// An action envelope: `result`, not `item`.
			const body = (await response.json()) as { result: SafeRepairResult };
			return body.result;
		});
	}
};
