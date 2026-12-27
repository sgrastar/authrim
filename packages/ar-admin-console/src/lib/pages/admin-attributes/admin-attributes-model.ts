/** The rules of Platform → Administrators → Admin attributes that do not need the screen. */
import { hasPermission, type AdminAccess } from '#lib/access/access.js';
import {
	ADMIN_ATTRIBUTE_TYPES,
	type AdminAttributeDefinition,
	type AdminAttributeInput,
	type AdminAttributePatch,
	type AdminAttributeType
} from '#lib/api/admin-attributes.js';
import { ApiError, ConflictError, ReleasePausedError } from '#lib/api/api-error.js';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';

export interface AdminAttributesAccess {
	read: boolean;
	/** Create and change definitions. */
	write: boolean;
	/** Delete definitions. */
	remove: boolean;
}

/**
 * The API checks twice: the route asks for the admin users' permission of the method, and the
 * handler asks for the admin roles' (read on every request, write to change or delete). The page
 * is a platform page, and finding the default tenant takes `admin:admin_users:read`.
 */
export function adminAttributesAccess(access: AdminAccess): AdminAttributesAccess {
	const has = (permission: string) => hasPermission(access, permission);
	const read = access.platform && has('admin:admin_users:read') && has('admin:admin_roles:read');
	const changes = read && has('admin:admin_roles:write');
	return {
		read,
		write: changes && has('admin:admin_users:write'),
		remove: changes && has('admin:admin_users:delete')
	};
}

export const isAttributeType = (type: string): type is AdminAttributeType =>
	(ADMIN_ATTRIBUTE_TYPES as readonly string[]).includes(type);

export interface AttributeDraft {
	name: string;
	type: string;
	displayName: string;
	description: string;
	allowedValues: string[];
	minValue: number | null;
	maxValue: number | null;
	regexPattern: string;
	required: boolean;
	multiValued: boolean;
}

export function emptyAttributeDraft(): AttributeDraft {
	return {
		name: '',
		type: 'string',
		displayName: '',
		description: '',
		allowedValues: [''],
		minValue: null,
		maxValue: null,
		regexPattern: '',
		required: false,
		multiValued: false
	};
}

export function attributeDraftFrom(attribute: AdminAttributeDefinition): AttributeDraft {
	return {
		name: attribute.name,
		type: attribute.type,
		displayName: attribute.displayName ?? '',
		description: attribute.description ?? '',
		allowedValues: attribute.allowedValues.length > 0 ? [...attribute.allowedValues] : [''],
		minValue: attribute.minValue,
		maxValue: attribute.maxValue,
		regexPattern: attribute.regexPattern ?? '',
		required: attribute.required,
		multiValued: attribute.multiValued
	};
}

const filled = (values: readonly string[]) =>
	values.map((value) => value.trim()).filter((value) => value !== '');

export interface AttributeProblems {
	name?: MessageKey;
	allowedValues?: MessageKey;
	range?: MessageKey;
	regexPattern?: MessageKey;
}

/** What stops the draft from being saved. Rules of other types than the draft's are ignored. */
export function attributeProblems(draft: AttributeDraft): AttributeProblems {
	const problems: AttributeProblems = {};
	if (!draft.name.trim()) problems.name = 'aat.form.nameRequired';
	if (draft.type === 'enum' && filled(draft.allowedValues).length === 0) {
		problems.allowedValues = 'aat.form.valuesRequired';
	}
	if (
		draft.type === 'number' &&
		draft.minValue !== null &&
		draft.maxValue !== null &&
		draft.minValue > draft.maxValue
	) {
		problems.range = 'aat.form.rangeOrder';
	}
	if (draft.type === 'string' && draft.regexPattern) {
		try {
			new RegExp(draft.regexPattern);
		} catch {
			problems.regexPattern = 'aat.form.patternInvalid';
		}
	}
	return problems;
}

export function attributeInput(draft: AttributeDraft): AdminAttributeInput {
	const type = isAttributeType(draft.type) ? draft.type : 'string';
	const displayName = draft.displayName.trim();
	const description = draft.description.trim();
	return {
		name: draft.name.trim(),
		type,
		...(displayName ? { displayName } : {}),
		...(description ? { description } : {}),
		...(type === 'enum' ? { allowedValues: filled(draft.allowedValues) } : {}),
		...(type === 'number' && draft.minValue !== null ? { minValue: draft.minValue } : {}),
		...(type === 'number' && draft.maxValue !== null ? { maxValue: draft.maxValue } : {}),
		...(type === 'string' && draft.regexPattern ? { regexPattern: draft.regexPattern } : {}),
		required: draft.required,
		multiValued: draft.multiValued
	};
}

/** Only what differs from the attribute as it was opened, among what its type has. */
export function attributePatch(
	before: AdminAttributeDefinition,
	draft: AttributeDraft
): AdminAttributePatch {
	const patch: AdminAttributePatch = {};
	const displayName = draft.displayName.trim();
	if (displayName !== (before.displayName ?? '').trim()) patch.displayName = displayName || null;
	const description = draft.description.trim();
	if (description !== (before.description ?? '').trim()) patch.description = description || null;
	if (before.type === 'enum') {
		const values = filled(draft.allowedValues);
		if (JSON.stringify(values) !== JSON.stringify(filled(before.allowedValues))) {
			patch.allowedValues = values;
		}
	}
	if (before.type === 'number') {
		if (draft.minValue !== before.minValue) patch.minValue = draft.minValue;
		if (draft.maxValue !== before.maxValue) patch.maxValue = draft.maxValue;
	}
	if (before.type === 'string' && draft.regexPattern !== (before.regexPattern ?? '')) {
		patch.regexPattern = draft.regexPattern || null;
	}
	if (draft.required !== before.required) patch.required = draft.required;
	if (draft.multiValued !== before.multiValued) patch.multiValued = draft.multiValued;
	return patch;
}

/** In the API's order (by name, by code point). */
export function withAttribute(
	list: readonly AdminAttributeDefinition[],
	attribute: AdminAttributeDefinition
): AdminAttributeDefinition[] {
	return [...list.filter((item) => item.id !== attribute.id), attribute].sort((a, b) =>
		a.name < b.name ? -1 : a.name > b.name ? 1 : 0
	);
}

export function attributeErrorKey(error: unknown): MessageKey {
	if (error instanceof ReleasePausedError) return 'common.releasePaused';
	if (error instanceof ConflictError) return 'aat.error.nameTaken';
	if (error instanceof ApiError) {
		if (error.status === 403) return 'aat.error.forbidden';
		if (error.status === 404) return 'aat.error.notFound';
	}
	return 'aat.error.generic';
}
