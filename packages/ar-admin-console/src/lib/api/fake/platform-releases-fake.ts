/** In-memory release rollout and drift findings for Storybook and tests, in the API's units. */
import { ApiError } from '../api-error';
import {
	driftFrom,
	rolloutFrom,
	type DriftFinding,
	type PlatformReleasesClient,
	type ReleaseRollout
} from '../platform-releases';

export interface FakePlatformReleasesOptions {
	rollout?: Partial<ReleaseRollout>;
	findings?: DriftFinding[];
	failRollout?: 403 | 503;
	failDrift?: 403 | 503;
	hang?: boolean;
}

const NOW = Date.UTC(2026, 11, 20, 9, 0, 0) / 1000;

export const IDLE_ROLLOUT: ReleaseRollout = {
	operationId: null,
	sourceVersion: null,
	targetVersion: null,
	phase: 'idle',
	completedTargets: 0,
	totalTargets: 0,
	adminMutationMode: 'available',
	lastErrorCode: null,
	updatedAt: null,
	blockedTargetCount: 0,
	blockedTargets: []
};

export const BLOCKED_ROLLOUT: ReleaseRollout = {
	operationId: 'release:demo:0.6.0',
	sourceVersion: '0.5.0',
	targetVersion: '0.6.0',
	phase: 'blocked',
	completedTargets: 5,
	totalTargets: 8,
	adminMutationMode: 'read_only',
	lastErrorCode: 'migration_target_blocked',
	updatedAt: NOW - 600,
	blockedTargetCount: 1,
	blockedTargets: [
		{
			targetId: 'core-shard-03',
			streamId: 'core-d1',
			attemptCount: 5,
			lastErrorCode: 'migration_statement_failed',
			updatedAt: NOW - 600
		}
	]
};

export const SAMPLE_FINDINGS: DriftFinding[] = [
	{
		findingId: 'drift:demo:actual_only:demo-old-router',
		workerScriptName: 'demo-old-router',
		reviewState: 'unreviewed',
		firstObservedAt: NOW - 9 * 86_400,
		lastObservedAt: NOW - 3_600
	},
	{
		findingId: 'drift:demo:actual_only:demo-status-page',
		workerScriptName: 'demo-status-page',
		reviewState: 'dismissed',
		firstObservedAt: NOW - 40 * 86_400,
		lastObservedAt: NOW - 3_600
	}
];

export function createFakePlatformReleases(
	options: FakePlatformReleasesOptions = {}
): PlatformReleasesClient {
	const enter = async (fail?: number) => {
		if (options.hang) await new Promise(() => {});
		if (fail) throw new ApiError(fail, '', 'Refused');
	};
	return {
		async rollout() {
			await enter(options.failRollout);
			return rolloutFrom({ rollout: { ...IDLE_ROLLOUT, ...options.rollout } });
		},
		async drift() {
			await enter(options.failDrift);
			return driftFrom({ items: options.findings ?? [] });
		}
	};
}
