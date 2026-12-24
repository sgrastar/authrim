import type { GuestPhase, RetentionPreview } from '#lib/api/account-lifecycle.js';
import { ConflictError } from '#lib/api/api-error.js';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';

export const PHASE_LABEL: Record<GuestPhase, MessageKey> = {
	active: 'lc.phase.active',
	upgrading: 'lc.phase.upgrading',
	registered: 'lc.phase.registered',
	deleting: 'lc.phase.deleting',
	deleted: 'lc.phase.deleted'
};

export const PHASE_TONE: Record<GuestPhase, 'success' | 'warning' | 'neutral' | 'info'> = {
	active: 'success',
	upgrading: 'info',
	registered: 'neutral',
	deleting: 'warning',
	deleted: 'neutral'
};

/** Whole days since the account was created. */
export function ageDays(createdAt: number, now: number): number {
	return Math.max(0, Math.floor((now - createdAt) / 86_400_000));
}

export interface RetentionEffect {
	/** Accounts whose deletion date changes. */
	changed: number;
	/** Of those, the ones already past the new date: deleted by the next maintenance run. */
	deletedNext: number;
}

export function retentionEffect(preview: RetentionPreview, now: number): RetentionEffect {
	const changed = preview.items.filter((item) => item.previousDueAt !== item.newDueAt);
	return {
		changed: changed.length,
		deletedNext: changed.filter((item) => item.newDueAt !== null && item.newDueAt <= now).length
	};
}

/**
 * The preview can no longer be applied: it expired, or the saved setting changed (the API's 409;
 * a release pause is not one of these).
 */
export function isStalePreview(error: unknown): boolean {
	return error instanceof ConflictError;
}
