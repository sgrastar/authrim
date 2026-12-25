/**
 * In-memory shard settings for Storybook and tests. Follows the Admin API's rule the page reacts
 * to: the authorization code count must equal the refresh token sharding's (400).
 */
import { ApiError, RejectedError } from '../api-error';
import type {
	PlatformScaleClient,
	RefreshSharding,
	RefreshStats,
	RegionShards,
	ShardKind,
	ShardSetting
} from '../platform-scale';

export interface FakePlatformScaleOptions {
	settings?: Partial<Record<ShardKind, ShardSetting>>;
	region?: Partial<RegionShards>;
	refresh?: Partial<RefreshSharding>;
	stats?: RefreshStats[];
	delay?: number;
	failOn?: Partial<Record<keyof PlatformScaleClient, 403 | 404 | 500>>;
}

const NOW = Date.UTC(2026, 11, 20, 2, 0, 0);

export function fakePlatformScale(options: FakePlatformScaleOptions = {}): PlatformScaleClient {
	const settings: Record<ShardKind, ShardSetting> = {
		code: { current: 4, source: 'default' },
		session: { current: 8, source: 'kv' },
		challenge: { current: 4, source: 'env' },
		revocation: { current: 16, source: 'kv' },
		...options.settings
	};
	const region: RegionShards = {
		generation: 2,
		totalShards: 20,
		regions: [
			{ region: 'apac', startShard: 0, endShard: 3, shardCount: 4 },
			{ region: 'enam', startShard: 4, endShard: 11, shardCount: 8 },
			{ region: 'weur', startShard: 12, endShard: 19, shardCount: 8 }
		],
		previousGenerations: 1,
		updatedAt: NOW,
		updatedBy: 'admin-api',
		errors: [],
		warnings: [],
		...options.region
	};
	const refresh: RefreshSharding = {
		generation: 2,
		shardCount: 4,
		previous: [{ generation: 1, shardCount: 8, deprecatedAt: NOW }],
		...options.refresh
	};
	const stats = options.stats ?? [
		{ generation: 2, total: 120, active: 100, revoked: 12, expired: 8 },
		{ generation: 1, total: 30, active: 2, revoked: 1, expired: 27 }
	];

	async function call<T>(name: keyof PlatformScaleClient, run: () => T): Promise<T> {
		if (options.delay) await new Promise((resolve) => setTimeout(resolve, options.delay));
		const status = options.failOn?.[name];
		if (status !== undefined) throw new ApiError(status, 'error', `Failed (${status})`);
		return run();
	}

	return {
		shardSetting: (kind) => call('shardSetting', () => ({ ...settings[kind] })),
		saveShardCount: (kind, shards) =>
			call('saveShardCount', () => {
				if (kind === 'code' && shards !== refresh.shardCount) {
					throw new RejectedError('AuthCode and RefreshToken must have identical shard counts', {
						current_refresh_token_shards: refresh.shardCount
					});
				}
				settings[kind] = { current: shards, source: 'kv' };
			}),
		resetRevocation: () =>
			call('resetRevocation', () => {
				settings.revocation = { current: 4, source: 'default' };
			}),
		regionShards: () => call('regionShards', () => structuredClone(region)),
		refreshSharding: () => call('refreshSharding', () => structuredClone(refresh)),
		refreshStats: () => call('refreshStats', () => structuredClone(stats))
	};
}
