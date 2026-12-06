import type { LogPlatformArchive } from '#lib/api/log-platform.js';

/**
 * What the Storage topology page warns about for the log archive. Pure, so the rules are tested
 * without drawing the page.
 *  - `token_missing`: r2_sql is selected, the archive honours it, and the deployment has no R2 SQL
 *    read token: every log read fails until the token is deployed or the engine is switched back.
 *  - `not_honoured`: r2_sql is selected but the archive is not in Pipelines mode (or is local
 *    staging only), so reads use `current` whatever is set.
 *  - `token_missing_pick`: current is selected and no token is deployed; a reminder not to pick
 *    r2_sql yet (the setting itself cannot refuse it).
 */
export type StorageWarning = 'token_missing' | 'not_honoured' | 'token_missing_pick';

/** Whether the archive reads through R2 SQL when asked to (Pipelines mode, not local staging). */
export function honoursR2Sql(archive: Pick<LogPlatformArchive, 'mode' | 'local_staging_only'>) {
	return archive.mode === 'pipeline' && !archive.local_staging_only;
}

export function storageWarnings(archive: LogPlatformArchive): StorageWarning[] {
	const engine = archive.query_engine;
	if (!engine) return [];
	if (engine.selected === 'r2_sql') {
		if (!honoursR2Sql(archive)) return ['not_honoured'];
		return engine.r2_sql_token_bound ? [] : ['token_missing'];
	}
	return !engine.r2_sql_token_bound && honoursR2Sql(archive) ? ['token_missing_pick'] : [];
}

/** The hot table lists more data manifests than the threshold: the next maintenance run folds them. */
export function hotManifestsDue(archive: Pick<LogPlatformArchive, 'hot_manifests'>): boolean {
	const hot = archive.hot_manifests;
	return !!hot && hot.data_manifests > hot.rewrite_threshold;
}
