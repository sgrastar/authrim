import { ApiError, isUnexposedRouteError } from '#lib/api/api-error.js';

/** Why a part of the page could not be read. */
export type LoadFailure = 'forbidden' | 'unavailable' | 'error';

export function loadFailure(error: unknown): LoadFailure {
	if (error instanceof ApiError && error.forbidden) return 'forbidden';
	return isUnexposedRouteError(error) ? 'unavailable' : 'error';
}
