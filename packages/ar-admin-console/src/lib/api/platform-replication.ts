/**
 * D1 read replication, switched on or off for the whole environment
 * (`/api/admin/platform/read-replication`).
 *
 * Platform-wide, so no tenant header is sent. A change asks for no step-up; the Idempotency-Key
 * the API requires is added by `adminFetch`.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { errorFromResponse } from './api-error';

export const REPLICATION_STATES = ['off', 'on', 'updating', 'attention_required'] as const;
export type ReplicationState = (typeof REPLICATION_STATES)[number];

export interface ReplicationStatus {
	desiredEnabled: boolean;
	state: ReplicationState;
	targetCount: number;
	convergedTargetCount: number;
}

export interface PlatformReplicationClient {
	status(signal?: AbortSignal): Promise<ReplicationStatus>;
	setEnabled(enabled: boolean): Promise<ReplicationStatus>;
}

function record(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function count(value: unknown): number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** Throws when the answer does not say what is wanted or in force: neither can be guessed. */
export function replicationStatusFromRow(value: unknown): ReplicationStatus {
	const row = record(record(value).readReplication);
	const state = REPLICATION_STATES.find((known) => known === row.aggregateStatus);
	if (!state || (row.desiredMode !== 'enabled' && row.desiredMode !== 'disabled')) {
		throw new Error('Unexpected read replication answer');
	}
	return {
		desiredEnabled: row.desiredMode === 'enabled',
		state,
		targetCount: count(row.targetCount),
		convergedTargetCount: count(row.convergedTargetCount)
	};
}

async function read(response: Response): Promise<ReplicationStatus> {
	if (!response.ok) throw await errorFromResponse(response);
	return replicationStatusFromRow(await response.json());
}

export function httpPlatformReplication(): PlatformReplicationClient {
	const url = `${API_BASE_URL}/api/admin/platform/read-replication`;
	return {
		async status(signal) {
			return read(await adminFetch(url, { signal, skipTenantHeader: true }));
		},
		async setEnabled(enabled) {
			return read(
				await adminFetch(url, {
					method: 'PUT',
					skipTenantHeader: true,
					includeJsonContentType: true,
					body: JSON.stringify({ enabled })
				})
			);
		}
	};
}
