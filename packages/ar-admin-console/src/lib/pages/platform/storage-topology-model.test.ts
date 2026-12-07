import { describe, expect, it } from 'vitest';
import { sampleLogPlatformStatus } from '#lib/api/fake/log-platform-fake.js';
import type { LogPlatformArchive } from '#lib/api/log-platform.js';
import { honoursR2Sql, hotManifestsDue, storageWarnings } from './storage-topology-model';

function archive(
	engine: NonNullable<LogPlatformArchive['query_engine']> | null,
	patch: Partial<LogPlatformArchive> = {}
): LogPlatformArchive {
	return { ...sampleLogPlatformStatus('healthy').archive, query_engine: engine, ...patch };
}

describe('storageWarnings', () => {
	it('is quiet when r2_sql is selected and the token is deployed', () => {
		expect(
			storageWarnings(archive({ selected: 'r2_sql', source: 'kv', r2_sql_token_bound: true }))
		).toEqual([]);
	});

	it('warns that every read fails when r2_sql is selected without the token', () => {
		expect(
			storageWarnings(archive({ selected: 'r2_sql', source: 'kv', r2_sql_token_bound: false }))
		).toEqual(['token_missing']);
	});

	it('says r2_sql is not used outside Pipelines mode, whatever the token', () => {
		const engine = { selected: 'r2_sql', source: 'env', r2_sql_token_bound: false } as const;
		expect(storageWarnings(archive(engine, { mode: 'scheduled' }))).toEqual(['not_honoured']);
		expect(storageWarnings(archive(engine, { local_staging_only: true }))).toEqual([
			'not_honoured'
		]);
	});

	it('reminds not to pick r2_sql while current is selected and the token is missing', () => {
		expect(
			storageWarnings(
				archive({ selected: 'current', source: 'default', r2_sql_token_bound: false })
			)
		).toEqual(['token_missing_pick']);
		expect(
			storageWarnings(archive({ selected: 'current', source: 'default', r2_sql_token_bound: true }))
		).toEqual([]);
	});

	it('shows nothing for a caller that is not given the engine', () => {
		expect(storageWarnings(archive(null))).toEqual([]);
	});
});

describe('honoursR2Sql', () => {
	it('needs the Pipelines mode and no local staging', () => {
		expect(honoursR2Sql({ mode: 'pipeline', local_staging_only: false })).toBe(true);
		expect(honoursR2Sql({ mode: 'pipeline', local_staging_only: true })).toBe(false);
		expect(honoursR2Sql({ mode: 'scheduled', local_staging_only: false })).toBe(false);
		expect(honoursR2Sql({ mode: null, local_staging_only: false })).toBe(false);
	});
});

describe('hotManifestsDue', () => {
	const hot = (data_manifests: number | null) =>
		({
			hot_manifests:
				data_manifests === null
					? null
					: { data_manifests, rewrite_threshold: 16, last_rewrite_at: null }
		}) as Pick<LogPlatformArchive, 'hot_manifests'>;

	it('is due only above the threshold', () => {
		expect(hotManifestsDue(hot(16))).toBe(false);
		expect(hotManifestsDue(hot(17))).toBe(true);
	});

	it('is quiet when the count is unknown', () => {
		expect(hotManifestsDue(hot(null))).toBe(false);
	});
});
