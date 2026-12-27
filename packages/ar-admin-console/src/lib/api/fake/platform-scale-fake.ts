/**
 * In-memory shard settings for Storybook and tests. Follows the Admin API's rules the page reacts
 * to: the authorization code count must equal the refresh token sharding's (400), and the region
 * shares must add up to 100, over allowed regions, with a shard count the regions divide (400).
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
	/** Saving this one count fails the first time; the others are saved. */
	failSaveOf?: ShardKind;
	/** Every save asked for is added here, by what it saves (`refresh`, `code`… `region`). */
	saves?: string[];
}

const NOW = Date.UTC(2026, 11, 20, 2, 0, 0);

export function fakePlatformScale(options: FakePlatformScaleOptions = {}): PlatformScaleClient {
	const settings: Record<ShardKind, ShardSetting> = {
		code: { current: 12, source: 'kv' },
		session: { current: 12, source: 'kv' },
		challenge: { current: 12, source: 'env' },
		revocation: { current: 12, source: 'kv' },
		...options.settings
	};
	const region: RegionShards = {
		generation: 2,
		totalShards: 12,
		regions: [
			{ region: 'apac', startShard: 0, endShard: 5, shardCount: 6 },
			{ region: 'enam', startShard: 6, endShard: 8, shardCount: 3 },
			{ region: 'weur', startShard: 9, endShard: 11, shardCount: 3 }
		],
		previousGenerations: 1,
		updatedAt: NOW,
		updatedBy: 'admin-api',
		allowedRegions: ['apac', 'enam', 'wnam', 'weur', 'eeur', 'oc', 'afr', 'me'],
		errors: [],
		warnings: [],
		...options.region
	};
	const refresh: RefreshSharding = {
		generation: 2,
		shardCount: 12,
		source: 'kv',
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

	let failing = options.failSaveOf;

	return {
		shardSetting: (kind) => call('shardSetting', () => ({ ...settings[kind] })),
		saveShardCount: (kind, shards, withRefresh = false) =>
			call('saveShardCount', () => {
				options.saves?.push(kind);
				if (kind === failing) {
					failing = undefined;
					throw new ApiError(500, 'error', 'Failed (500)');
				}
				if (kind === 'code' && !withRefresh && shards !== refresh.shardCount) {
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
		saveRegionShards: (totalShards, distribution) =>
			call('saveRegionShards', () => {
				options.saves?.push('region');
				const shares = Object.entries(distribution).filter(([, share]) => share > 0);
				if (
					shares.reduce((sum, [, share]) => sum + share, 0) !== 100 ||
					totalShards % shares.length !== 0 ||
					Object.keys(distribution).some((name) => !region.allowedRegions.includes(name))
				) {
					throw new ApiError(400, 'invalid_request', 'Invalid value');
				}
				let start = 0;
				region.regions = shares
					.sort(([, a], [, b]) => b - a)
					.map(([name, share], index) => {
						const shardCount =
							index === shares.length - 1
								? totalShards - start
								: Math.round((totalShards * share) / 100);
						const row = {
							region: name,
							startShard: start,
							endShard: start + shardCount - 1,
							shardCount
						};
						start += shardCount;
						return row;
					});
				region.totalShards = totalShards;
				region.generation += 1;
				region.previousGenerations += 1;
				return structuredClone(region);
			}),
		refreshSharding: () => call('refreshSharding', () => structuredClone(refresh)),
		saveRefreshSharding: (shardCount) =>
			call('saveRefreshSharding', () => {
				options.saves?.push('refresh');
				if (shardCount !== refresh.shardCount) {
					refresh.previous = [
						{ generation: refresh.generation, shardCount: refresh.shardCount, deprecatedAt: NOW },
						...refresh.previous
					];
					refresh.generation += 1;
					refresh.shardCount = shardCount;
					refresh.source = 'kv';
				}
				return structuredClone(refresh);
			}),
		refreshStats: () => call('refreshStats', () => structuredClone(stats))
	};
}
