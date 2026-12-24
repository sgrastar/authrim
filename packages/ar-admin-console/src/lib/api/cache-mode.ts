/**
 * The platform's cache mode (`/api/admin/settings/cache-mode`): how long the deployment keeps what
 * it caches. One value for every tenant; only a system administrator may read or change it.
 * Per-app overrides (`/api/admin/clients/{id}/cache-mode`) are not part of this client.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { errorFromResponse } from './api-error';

export const CACHE_MODES = ['fixed', 'maintenance'] as const;
export type CacheMode = (typeof CACHE_MODES)[number];

/**
 * The kinds of cached data the runtime actually times by the mode (discovery documents, tenant
 * profiles, apps' web origins). The API's table lists more, which nothing reads yet.
 */
export const CACHE_ITEMS = ['discovery', 'tenant', 'policy'] as const;
export type CacheItem = (typeof CACHE_ITEMS)[number];

export interface CacheModeState {
	/** The mode in effect. */
	effective: CacheMode;
	/** False: nothing is saved, so the built-in default applies. */
	saved: boolean;
	/** Seconds each kind is kept, per mode; null when the API did not say. */
	ttl: Record<CacheMode, Record<CacheItem, number | null>>;
}

export interface CacheModeClient {
	get(signal?: AbortSignal): Promise<CacheModeState>;
	set(mode: CacheMode): Promise<void>;
}

type Row = Record<string, unknown>;

const record = (value: unknown): Row =>
	value !== null && typeof value === 'object' ? (value as Row) : {};

const isMode = (value: unknown): value is CacheMode => value === 'fixed' || value === 'maintenance';

function ttlFrom(value: unknown): Record<CacheItem, number | null> {
	const row = record(record(value).ttl_config);
	return Object.fromEntries(
		CACHE_ITEMS.map((item) => [item, typeof row[item] === 'number' ? row[item] : null])
	) as Record<CacheItem, number | null>;
}

/** The two reads of the API (`cache-mode` and `cache-mode/info`) as one state. */
export function cacheModeFrom(current: unknown, info: unknown): CacheModeState {
	const state = record(current);
	const modes = record(record(info).modes);
	// Showing a made-up mode would invite a change from the wrong starting point.
	if (!isMode(state.effective)) throw new Error('Unknown cache mode in the answer');
	return {
		effective: state.effective,
		saved: isMode(state.mode),
		ttl: { fixed: ttlFrom(modes.fixed), maintenance: ttlFrom(modes.maintenance) }
	};
}

export function httpCacheMode(): CacheModeClient {
	const url = `${API_BASE_URL}/api/admin/settings/cache-mode`;
	const read = async (path: string, signal?: AbortSignal): Promise<unknown> => {
		const response = await adminFetch(path, { signal });
		if (!response.ok) throw await errorFromResponse(response);
		return response.json();
	};
	return {
		async get(signal) {
			const [current, info] = await Promise.all([read(url, signal), read(`${url}/info`, signal)]);
			return cacheModeFrom(current, info);
		},
		async set(mode) {
			const response = await adminFetch(url, {
				method: 'POST',
				includeJsonContentType: true,
				body: JSON.stringify({ mode })
			});
			if (!response.ok) throw await errorFromResponse(response);
		}
	};
}
