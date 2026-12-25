import { ADMIN_ROLE_GROUPS } from '@authrim/ar-lib-core/constants/admin-roles';
import { hasPermission, type AdminAccess } from '#lib/access/access.js';
import { ReleasePausedError, ApiError } from '#lib/api/api-error.js';
import { SHARDS_MAX, SHARDS_MIN } from '#lib/api/platform-scale.js';

export interface PlatformScaleAccess {
	/** Open the page. */
	read: boolean;
	/** Save shard counts and reset the revocation settings. */
	write: boolean;
}

/**
 * Every shard route asks for the system administrator (`ar_super_admin` through a global
 * assignment) on top of the settings permission. The session says only that some assignment is
 * global and which roles the admin has, so an admin whose super admin role is for one tenant
 * while another role is global is offered the page and refused by the API.
 */
export function platformScaleAccess(access: AdminAccess): PlatformScaleAccess {
	const superAdmin =
		access.platform &&
		access.roles.some((role) => (ADMIN_ROLE_GROUPS.platform as readonly string[]).includes(role));
	const read = superAdmin && hasPermission(access, 'admin:settings:read');
	return { read, write: read && hasPermission(access, 'admin:settings:write') };
}

/**
 * Whether the number in the field can be saved. `required` is the only number the API accepts
 * (the authorization code count must equal the refresh token sharding's); null when any will do.
 */
export function canSaveCount(
	draft: number | null,
	current: number | null,
	required: number | null = null
): draft is number {
	if (draft === null || !Number.isInteger(draft)) return false;
	if (draft < SHARDS_MIN || draft > SHARDS_MAX || draft === current) return false;
	return required === null || draft === required;
}

/** A region's part of all shards, in percent with at most one decimal. */
export function sharePercent(shardCount: number, total: number): number {
	return total > 0 ? Math.round((shardCount / total) * 1000) / 10 : 0;
}

export type ScaleErrorKey =
	| 'psc.err.forbidden'
	| 'psc.err.paused'
	| 'psc.err.mustMatch'
	| 'psc.err.generic';

export function scaleErrorKey(failure: unknown): ScaleErrorKey {
	if (failure instanceof ReleasePausedError) return 'psc.err.paused';
	if (failure instanceof ApiError) {
		if (failure.forbidden) return 'psc.err.forbidden';
		if (failure.body.current_refresh_token_shards !== undefined) return 'psc.err.mustMatch';
	}
	return 'psc.err.generic';
}
