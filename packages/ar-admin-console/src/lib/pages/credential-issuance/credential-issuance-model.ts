/**
 * The pure parts of the credential issuance page: what the admin has changed, which changes need
 * a confirmation first, and the words for the key storage levels.
 */
import { StepUpCancelledError } from '#lib/api/admin-step-up.js';
import { ApiError, ReleasePausedError } from '#lib/api/api-error.js';
import {
	KEY_STORAGE_LEVELS,
	type EndUserIssuance,
	type EndUserIssuanceInput,
	type KeyStorageLevel
} from '#lib/api/credential-issuance.js';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';

export const KEY_STORAGE_LABEL: Record<KeyStorageLevel, MessageKey> = {
	iso_18045_basic: 'ci.storage.basic',
	'iso_18045_enhanced-basic': 'ci.storage.enhancedBasic',
	iso_18045_moderate: 'ci.storage.moderate',
	iso_18045_high: 'ci.storage.high'
};

/** Every level, weakest first, for a dropdown. */
export const KEY_STORAGE_CHOICES: readonly KeyStorageLevel[] = KEY_STORAGE_LEVELS;

/** What the form holds: the setting as the admin has edited it. */
export function draftOf(setting: EndUserIssuance): EndUserIssuanceInput {
	return {
		enabled: setting.enabled,
		allowedRoleIds: setting.allowedRoles.map((role) => role.id),
		minimumKeyStorage: setting.minimumKeyStorage
	};
}

/** The roles are a set: the order they were picked in is not a change. */
export function isDirty(setting: EndUserIssuance, draft: EndUserIssuanceInput): boolean {
	const saved = new Set(setting.allowedRoles.map((role) => role.id));
	return (
		draft.enabled !== setting.enabled ||
		draft.minimumKeyStorage !== setting.minimumKeyStorage ||
		draft.allowedRoleIds.length !== saved.size ||
		draft.allowedRoleIds.some((id) => !saved.has(id))
	);
}

/**
 * Switching issuance off revokes every end-user credential of the tenant (asynchronously, and
 * for good), so the save is held for a confirmation.
 */
export function disablesIssuance(setting: EndUserIssuance, draft: EndUserIssuanceInput): boolean {
	return setting.enabled && !draft.enabled;
}

/**
 * Saves that narrow who qualifies while issuance stays on: from no role restriction to a list, or
 * a role taken off the list. Holders who no longer qualify have their credentials revoked, so the
 * save is held for a confirmation. Adding roles (or lifting the restriction) needs none.
 */
export function narrowsIssuance(setting: EndUserIssuance, draft: EndUserIssuanceInput): boolean {
	if (!setting.enabled || !draft.enabled) return false;
	if (setting.allowedRoles.length === 0) return draft.allowedRoleIds.length > 0;
	if (draft.allowedRoleIds.length === 0) return false;
	const kept = new Set(draft.allowedRoleIds);
	return setting.allowedRoles.some((role) => !kept.has(role.id));
}

/** The level and every stronger one, which is what a wallet's key may be. */
export function acceptedLevels(minimum: KeyStorageLevel): KeyStorageLevel[] {
	return KEY_STORAGE_LEVELS.slice(KEY_STORAGE_LEVELS.indexOf(minimum));
}

/** Credentials are counted for the confirmation; thousands separators follow the language. */
export function formatCount(count: number, locale: string): string {
	return new Intl.NumberFormat(locale).format(count);
}

/** The message for a save that did not go through; a conflict is told apart by `isConflict`. */
export function failureKey(failure: unknown): MessageKey {
	if (failure instanceof StepUpCancelledError) return 'settings.stepUpCancelled';
	if (failure instanceof ReleasePausedError) return 'common.releasePaused';
	if (failure instanceof ApiError) {
		if (failure.status === 409) return 'ci.err.conflict';
		if (failure.status === 400) return 'ci.err.invalid';
		if (failure.status === 403) return 'ci.err.forbidden';
	}
	return 'common.saveFailed';
}

export const isConflict = (failure: unknown): boolean =>
	failure instanceof ApiError && !(failure instanceof ReleasePausedError) && failure.status === 409;

export const isUnreadable = (failure: unknown): boolean =>
	failure instanceof ApiError && failure.status === 503;

export const isForbidden = (failure: unknown): boolean =>
	failure instanceof ApiError && failure.status === 403;
