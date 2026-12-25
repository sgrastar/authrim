import { hasPermission, type AdminAccess } from '#lib/access/access.js';
import {
	ADMIN_USER_TYPE,
	type AdminRelationshipInput,
	type PermissionLevel
} from '#lib/api/admin-relationships.js';
import { ApiError, ConflictError, ReleasePausedError } from '#lib/api/api-error.js';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';

export const RELATIONSHIP_PAGE_TABS = ['relationships', 'definitions'] as const;
export type RelationshipPageTab = (typeof RELATIONSHIP_PAGE_TABS)[number];

export interface AdminRelationshipsAccess {
	/** See relationships and their types. */
	read: boolean;
	/** Create relationships and types, change types. */
	write: boolean;
	/** Delete them: the route asks the delete permission, the handler the write one too. */
	remove: boolean;
	/** Look administrators up by name (`admin:admin_users:read`). */
	admins: boolean;
}

export function adminRelationshipsAccess(access: AdminAccess): AdminRelationshipsAccess {
	// A platform page: the default tenant these belong to is named only to a platform admin who
	// may list administrators.
	const read =
		access.platform &&
		hasPermission(access, 'admin:admin_users:read') &&
		hasPermission(access, 'admin:admin_roles:read');
	const write = read && hasPermission(access, 'admin:admin_roles:write');
	return {
		read,
		write,
		remove: write && hasPermission(access, 'admin:admin_roles:delete'),
		admins: hasPermission(access, 'admin:admin_users:read')
	};
}

export interface RelationshipForm {
	relationship_type: string;
	from_type: string;
	from_id: string;
	to_type: string;
	to_id: string;
	permission_level: PermissionLevel;
	is_transitive: boolean;
	is_bidirectional: boolean;
}

export const emptyRelationshipForm = (relationshipType = ''): RelationshipForm => ({
	relationship_type: relationshipType,
	from_type: ADMIN_USER_TYPE,
	from_id: '',
	to_type: ADMIN_USER_TYPE,
	to_id: '',
	permission_level: 'full',
	is_transitive: false,
	is_bidirectional: false
});

export type RelationshipProblems = Partial<
	Record<'relationship_type' | 'from_type' | 'from_id' | 'to_type' | 'to_id', MessageKey>
>;

export function relationshipProblems(form: RelationshipForm): RelationshipProblems {
	const problems: RelationshipProblems = {};
	for (const field of ['relationship_type', 'from_type', 'from_id', 'to_type', 'to_id'] as const) {
		if (!form[field].trim()) problems[field] = 'arl.form.required';
	}
	return problems;
}

export function relationshipInput(
	form: RelationshipForm,
	expiresAt: number | null
): AdminRelationshipInput {
	return {
		...form,
		from_type: form.from_type.trim(),
		from_id: form.from_id.trim(),
		to_type: form.to_type.trim(),
		to_id: form.to_id.trim(),
		...(expiresAt === null ? {} : { expires_at: expiresAt })
	};
}

/** What the end as typed means: the time, nothing (no end), or what is wrong with it. */
export function readEnd(
	typed: string,
	ms: number | undefined,
	incomplete: boolean,
	now = Date.now()
): { ms: number | null; problem?: MessageKey } {
	if (incomplete || (typed && ms === undefined)) return { ms: null, problem: 'arl.end.invalid' };
	if (!typed || ms === undefined) return { ms: null };
	if (ms <= now) return { ms: null, problem: 'arl.end.past' };
	return { ms };
}

/** Why a write was refused, in words for the dialog or a toast. */
export function relationshipErrorKey(
	failure: unknown,
	target: 'relationship' | 'type'
): MessageKey {
	if (failure instanceof ReleasePausedError) return 'arl.error.paused';
	if (failure instanceof ConflictError) {
		return target === 'type' ? 'arl.error.typeExists' : 'arl.error.exists';
	}
	if (failure instanceof ApiError) {
		if (failure.status === 403) return 'arl.error.forbidden';
		if (failure.status === 404) {
			return /admin user/i.test(failure.message) ? 'arl.error.adminMissing' : 'arl.error.gone';
		}
	}
	return 'arl.error.failed';
}
