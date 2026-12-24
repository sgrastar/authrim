/**
 * Platform → Infrastructure → Control plane: how far the database updates of the current release
 * have got (`GET /api/admin/platform/control-plane/release-rollout`) and which Workers exist at
 * the provider without Authrim expecting them (`…/drift-findings`).
 *
 * Both are read only here. A release is started, verified and finished by the setup tool; the
 * API has no promote or rollback. Its two writes (retry one blocked database, mark a finding
 * reviewed) are not offered by the console.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { errorFromResponse } from './api-error';

export type ReleasePhase =
	| 'idle'
	| 'database_rollout'
	| 'blocked'
	| 'awaiting_setup'
	| 'verifying'
	| 'completed';

export interface ReleaseBlockedTarget {
	targetId: string;
	streamId: string;
	attemptCount: number;
	lastErrorCode: string;
	/** Epoch ms. */
	updatedAt: number | null;
}

export interface ReleaseRollout {
	operationId: string | null;
	sourceVersion: string | null;
	targetVersion: string | null;
	phase: ReleasePhase;
	completedTargets: number;
	totalTargets: number;
	/** `read_only`: the Admin API takes no changes while the release is under way. */
	adminMutationMode: 'available' | 'read_only';
	lastErrorCode: string | null;
	/** Epoch ms. */
	updatedAt: number | null;
	/** All blocked databases; `blockedTargets` names at most 100 of them. */
	blockedTargetCount: number;
	blockedTargets: ReleaseBlockedTarget[];
}

export interface DriftFinding {
	findingId: string;
	workerScriptName: string;
	reviewState: 'unreviewed' | 'reviewed' | 'dismissed';
	/** Epoch ms. */
	firstObservedAt: number | null;
	lastObservedAt: number | null;
}

export interface PlatformReleasesClient {
	rollout(): Promise<ReleaseRollout>;
	/** Unresolved findings, at most 100. */
	drift(): Promise<DriftFinding[]>;
}

/** Control sends seconds; a value already in ms is kept. */
export function controlTime(value: unknown): number | null {
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
	return value < 1e12 ? value * 1000 : value;
}

export function rolloutFrom(body: { rollout: ReleaseRollout }): ReleaseRollout {
	const { rollout } = body;
	return {
		...rollout,
		updatedAt: controlTime(rollout.updatedAt),
		blockedTargets: rollout.blockedTargets.map((target) => ({
			...target,
			updatedAt: controlTime(target.updatedAt)
		}))
	};
}

export function driftFrom(body: { items: DriftFinding[] }): DriftFinding[] {
	return body.items.map((item) => ({
		findingId: item.findingId,
		workerScriptName: item.workerScriptName,
		reviewState: item.reviewState,
		firstObservedAt: controlTime(item.firstObservedAt),
		lastObservedAt: controlTime(item.lastObservedAt)
	}));
}

async function read<T>(path: string): Promise<T> {
	const response = await adminFetch(`${API_BASE_URL}/api/admin/platform/control-plane/${path}`, {
		skipTenantHeader: true
	});
	if (!response.ok) throw await errorFromResponse(response);
	return (await response.json()) as T;
}

export const httpPlatformReleases: PlatformReleasesClient = {
	async rollout() {
		return rolloutFrom(await read('release-rollout'));
	},
	async drift() {
		return driftFrom(await read('drift-findings'));
	}
};
