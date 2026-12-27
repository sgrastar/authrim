/** In-memory read replication for Storybook and tests. */
import { ApiError } from '../api-error';
import type { PlatformReplicationClient, ReplicationStatus } from '../platform-replication';

export interface FakePlatformReplicationOptions {
	status?: Partial<ReplicationStatus>;
	failOn?: Partial<Record<keyof PlatformReplicationClient, 403 | 409 | 500 | 503>>;
}

export function fakePlatformReplication(
	options: FakePlatformReplicationOptions = {}
): PlatformReplicationClient {
	let current: ReplicationStatus = {
		desiredEnabled: false,
		state: 'off',
		targetCount: 0,
		convergedTargetCount: 0,
		...options.status
	};

	function check(name: keyof PlatformReplicationClient): void {
		const status = options.failOn?.[name];
		if (status !== undefined) throw new ApiError(status, 'error', `Failed (${status})`);
	}

	return {
		async status() {
			check('status');
			return { ...current };
		},
		async setEnabled(enabled) {
			check('setEnabled');
			current = { ...current, desiredEnabled: enabled, state: 'updating' };
			return { ...current };
		}
	};
}
