/**
 * How many shards each stateful store is spread over (`/api/admin/settings/*-shards`).
 *
 * The four shard counts are platform-wide (their keys carry no tenant). The region shard
 * settings and the refresh token sharding belong to the tenant named in the request.
 *
 * The API keeps no version of these values and asks for no step-up, so a save is sent as it is.
 * The authorization code and refresh token counts must be the same. The refresh token sharding is
 * saved first, with `skip_sync_check`. `code-shards` saved right after it also carries the flag:
 * the API compares with a copy of the refresh token count it keeps for about 10 seconds, and
 * would refuse the number just saved. Saved on its own, `code-shards` is still compared.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { errorFromResponse } from './api-error';

export const SHARD_KINDS = ['code', 'session', 'challenge', 'revocation'] as const;
export type ShardKind = (typeof SHARD_KINDS)[number];

/** `kv`: set through this API; `env`: from the deployment's variable; `default`: the code's. */
export type ShardSource = 'kv' | 'env' | 'default';

export interface ShardSetting {
	/** The number in force; null when the stored value is not a number. */
	current: number | null;
	source: ShardSource;
}

export interface RegionRow {
	region: string;
	startShard: number;
	endShard: number;
	shardCount: number;
}

export interface RegionShards {
	generation: number;
	totalShards: number;
	regions: RegionRow[];
	previousGenerations: number;
	updatedAt: number | null;
	updatedBy: string | null;
	/** The regions the tenant's data residency allows. */
	allowedRegions: string[];
	errors: string[];
	warnings: string[];
}

export interface RefreshGeneration {
	generation: number;
	shardCount: number;
	deprecatedAt: number | null;
}

export interface RefreshSharding {
	generation: number;
	shardCount: number;
	/** Never `env`: the API reads no variable for it. */
	source: 'kv' | 'default';
	previous: RefreshGeneration[];
}

export interface RefreshStats {
	generation: number;
	total: number;
	active: number;
	revoked: number;
	expired: number;
}

export interface PlatformScaleClient {
	shardSetting(kind: ShardKind, signal?: AbortSignal): Promise<ShardSetting>;
	/** `code` answers 400 `validation_failed` when it differs from the refresh token sharding. */
	/**
	 * `withRefresh`: the refresh token sharding was saved to the same number just before, so the
	 * API's comparison (which may still see the number before it) is left out. Only for `code`.
	 */
	saveShardCount(kind: ShardKind, shards: number, withRefresh?: boolean): Promise<void>;
	/** Deletes the stored revocation shard settings, generations included. */
	resetRevocation(): Promise<void>;
	regionShards(signal?: AbortSignal): Promise<RegionShards>;
	/** The shares are whole percentages of the active regions and add up to 100. */
	saveRegionShards(
		totalShards: number,
		regionDistribution: Record<string, number>
	): Promise<RegionShards>;
	refreshSharding(signal?: AbortSignal): Promise<RefreshSharding>;
	/** Starts a new generation, unless the count is the current one. */
	saveRefreshSharding(shardCount: number): Promise<RefreshSharding>;
	refreshStats(signal?: AbortSignal): Promise<RefreshStats[]>;
}

type Row = Record<string, unknown>;

const record = (value: unknown): Row =>
	value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const rows = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const texts = (value: unknown): string[] =>
	rows(value).filter((item): item is string => typeof item === 'string');
/** The database answers counts as numbers or, on PostgreSQL, as strings. */
const numberOrNull = (value: unknown): number | null => {
	const read = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
	return typeof read === 'number' && Number.isFinite(read) ? read : null;
};
const count = (value: unknown): number => numberOrNull(value) ?? 0;

export function shardSettingFromRow(kind: ShardKind, value: unknown): ShardSetting {
	const row = record(value);
	const current = numberOrNull(row.current);
	if (kind !== 'revocation') {
		const source = row.source === 'kv' || row.source === 'env' ? row.source : 'default';
		return { current, source };
	}
	// The revocation GET names no source. It reads the stored settings first, then the variable.
	const stored = !!row.legacy_kv_value || typeof row.updatedBy === 'string';
	const fromEnv = (numberOrNull(row.env_value) ?? 0) > 0;
	return { current, source: stored ? 'kv' : fromEnv ? 'env' : 'default' };
}

export function regionShardsFromRow(value: unknown): RegionShards {
	const row = record(value);
	const validation = record(row.validation);
	return {
		generation: count(row.currentGeneration),
		totalShards: count(row.currentTotalShards),
		regions: Object.entries(record(row.currentRegions))
			.map(([region, range]) => {
				const item = record(range);
				return {
					region,
					startShard: count(item.startShard),
					endShard: count(item.endShard),
					shardCount: count(item.shardCount)
				};
			})
			.sort((a, b) => a.startShard - b.startShard || a.region.localeCompare(b.region)),
		// The answer to a save gives the number of generations instead of the list, and no name.
		previousGenerations: Array.isArray(row.previousGenerations)
			? row.previousGenerations.length
			: count(row.previousGenerationsCount),
		updatedAt: numberOrNull(row.updatedAt),
		updatedBy: typeof row.updatedBy === 'string' ? row.updatedBy : null,
		allowedRegions: texts(record(row.residency).allowedRegions),
		errors: texts(validation.errors),
		warnings: texts(validation.warnings)
	};
}

export function refreshShardingFromRow(value: unknown): RefreshSharding {
	const config = record(record(value).config);
	const generation = count(config.currentGeneration);
	return {
		generation,
		shardCount: count(config.currentShardCount),
		// The API names no source. The code's default is generation 1 and nobody's change.
		source: generation > 1 || typeof config.updatedBy === 'string' ? 'kv' : 'default',
		previous: rows(config.previousGenerations).map((entry) => {
			const item = record(entry);
			return {
				generation: count(item.generation),
				shardCount: count(item.shardCount),
				deprecatedAt: numberOrNull(item.deprecatedAt)
			};
		})
	};
}

export function refreshStatsFromRow(value: unknown): RefreshStats[] {
	return rows(record(value).stats).map((entry) => {
		const item = record(entry);
		return {
			generation: count(item.generation),
			total: count(item.total),
			active: count(item.active),
			revoked: count(item.revoked),
			expired: count(item.expired)
		};
	});
}

async function readJson(response: Response): Promise<Row> {
	if (!response.ok) throw await errorFromResponse(response);
	return record(await response.json());
}

export function httpPlatformScale(tenantId?: string): PlatformScaleClient {
	const base = `${API_BASE_URL}/api/admin/settings`;
	const get = async (path: string, signal?: AbortSignal) =>
		readJson(await adminFetch(`${base}/${path}`, { signal, tenantId }));
	const put = async (path: string, body: Row) =>
		readJson(
			await adminFetch(`${base}/${path}`, {
				method: 'PUT',
				tenantId,
				includeJsonContentType: true,
				body: JSON.stringify(body)
			})
		);

	return {
		async shardSetting(kind, signal) {
			return shardSettingFromRow(kind, await get(`${kind}-shards`, signal));
		},
		async saveShardCount(kind, shards, withRefresh = false) {
			const skip = kind === 'code' && withRefresh;
			await put(`${kind}-shards`, skip ? { shards, skip_sync_check: true } : { shards });
		},
		async resetRevocation() {
			await readJson(await adminFetch(`${base}/revocation-shards`, { method: 'DELETE', tenantId }));
		},
		async regionShards(signal) {
			return regionShardsFromRow(await get('region-shards', signal));
		},
		async saveRegionShards(totalShards, regionDistribution) {
			return regionShardsFromRow(await put('region-shards', { totalShards, regionDistribution }));
		},
		async refreshSharding(signal) {
			return refreshShardingFromRow(await get('refresh-token-sharding', signal));
		},
		async saveRefreshSharding(shardCount) {
			return refreshShardingFromRow(
				await put('refresh-token-sharding', { shardCount, skip_sync_check: true })
			);
		},
		async refreshStats(signal) {
			return refreshStatsFromRow(await get('refresh-token-sharding/stats', signal));
		}
	};
}
