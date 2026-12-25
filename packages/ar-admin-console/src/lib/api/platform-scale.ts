/**
 * How many shards each stateful store is spread over (`/api/admin/settings/*-shards`).
 *
 * The four shard counts are platform-wide (their keys carry no tenant). The region shard
 * settings and the refresh token sharding belong to the tenant named in the request.
 *
 * The API keeps no version of these values and asks for no step-up, so a save is sent as it is.
 * `code-shards` is saved without `skip_sync_check`: the API then refuses a number other than the
 * refresh token sharding's, which this console does not change.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { errorFromResponse } from './api-error';

export const SHARD_KINDS = ['code', 'session', 'challenge', 'revocation'] as const;
export type ShardKind = (typeof SHARD_KINDS)[number];

export const SHARDS_MIN = 1;
export const SHARDS_MAX = 256;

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
	saveShardCount(kind: ShardKind, shards: number): Promise<void>;
	/** Deletes the stored revocation shard settings, generations included. */
	resetRevocation(): Promise<void>;
	regionShards(signal?: AbortSignal): Promise<RegionShards>;
	refreshSharding(signal?: AbortSignal): Promise<RefreshSharding>;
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
		previousGenerations: rows(row.previousGenerations).length,
		updatedAt: numberOrNull(row.updatedAt),
		updatedBy: typeof row.updatedBy === 'string' ? row.updatedBy : null,
		errors: texts(validation.errors),
		warnings: texts(validation.warnings)
	};
}

export function refreshShardingFromRow(value: unknown): RefreshSharding {
	const config = record(record(value).config);
	return {
		generation: count(config.currentGeneration),
		shardCount: count(config.currentShardCount),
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

	return {
		async shardSetting(kind, signal) {
			return shardSettingFromRow(kind, await get(`${kind}-shards`, signal));
		},
		async saveShardCount(kind, shards) {
			await readJson(
				await adminFetch(`${base}/${kind}-shards`, {
					method: 'PUT',
					tenantId,
					includeJsonContentType: true,
					body: JSON.stringify({ shards })
				})
			);
		},
		async resetRevocation() {
			await readJson(await adminFetch(`${base}/revocation-shards`, { method: 'DELETE', tenantId }));
		},
		async regionShards(signal) {
			return regionShardsFromRow(await get('region-shards', signal));
		},
		async refreshSharding(signal) {
			return refreshShardingFromRow(await get('refresh-token-sharding', signal));
		},
		async refreshStats(signal) {
			return refreshStatsFromRow(await get('refresh-token-sharding/stats', signal));
		}
	};
}
