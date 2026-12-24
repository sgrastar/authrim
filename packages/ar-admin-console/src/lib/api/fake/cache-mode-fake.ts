/** An in-memory cache mode API for Storybook and tests. */
import { ApiError } from '../api-error';
import type { CacheMode, CacheModeClient, CacheModeState } from '../cache-mode';

export interface FakeCacheModeOptions {
	/** The saved mode; null (default) means nothing is saved. */
	mode?: CacheMode | null;
	delay?: number;
	/** Reading fails: with a status, or `unexposed` (the deployment does not serve the route). */
	failGet?: 403 | 500 | 'unexposed';
	/** Changing fails. */
	failSet?: boolean;
}

export function createFakeCacheMode(options: FakeCacheModeOptions = {}): CacheModeClient {
	let mode = options.mode ?? null;
	const wait = () => new Promise<void>((resolve) => setTimeout(resolve, options.delay ?? 0));
	return {
		async get(): Promise<CacheModeState> {
			await wait();
			if (options.failGet === 'unexposed') throw new ApiError(404, 'not_found', '404');
			if (options.failGet) throw new ApiError(options.failGet, 'error', 'Failed');
			return {
				effective: mode ?? 'fixed',
				saved: mode !== null,
				ttl: {
					fixed: { discovery: 300, tenant: 1800, policy: 300 },
					maintenance: { discovery: 30, tenant: 30, policy: 30 }
				}
			};
		},
		async set(next) {
			await wait();
			if (options.failSet) {
				throw new ApiError(503, 'service_unavailable', 'AUTHRIM_CONFIG is not configured');
			}
			mode = next;
		}
	};
}
