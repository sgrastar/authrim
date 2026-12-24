/**
 * What the Protected resources pages (Access → Protected resources) work with, apart from drawing
 * it: the resource grammar of the Check API, the action table of a type, the form of a
 * per-resource permission, and what to tell the admin when the API refuses a change.
 */
import { ApiError } from '#lib/api/api-error.js';
import type {
	PermissionSubject,
	ResourcePermission,
	ResourcePermissionInput,
	ResourceType
} from '#lib/api/check-resources.js';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';
import { apiCode, authzRefusal, type AuthzRefusal } from './authz-errors';

export type ResourcesTab = 'types' | 'resources' | 'permissions';
export const RESOURCES_TABS: readonly ResourcesTab[] = ['types', 'resources', 'permissions'];

// The grammar and limits of ar-lib-core check-resource-registry.ts and permission-grammar.ts,
// mirrored here: the console does not import them.
const NAME = /^[a-z][a-z0-9_]*$/;
const NAME_MAX = 64;
// eslint-disable-next-line no-control-regex
const ID = /^[^\s:\u0000-\u001f\u007f-\u009f]+$/;
const ID_MAX = 256;
export const MAX_ACTIONS = 64;

/** A resource type, action or relation name, as the API takes it. */
export const isResourceName = (value: string) => value.length <= NAME_MAX && NAME.test(value);

/** A resource id a check can name (`.` and `..` cannot be registered). */
export const isResourceId = (value: string) =>
	ID.test(value) &&
	value !== '.' &&
	value !== '..' &&
	value !== '__type__' &&
	[...value].length <= ID_MAX;

export const resourceNameProblem = (value: string): MessageKey | undefined =>
	isResourceName(value.trim()) ? undefined : 'res.name.invalid';

// ---------------------------------------------------------------------------------------------
// A type's actions
// ---------------------------------------------------------------------------------------------

export interface ActionRow extends Record<string, unknown> {
	action: string;
	relation: string;
}

export interface TypeDraft {
	actions: ActionRow[];
}

export const typeDraftOf = (relations: Readonly<Record<string, string>>): TypeDraft => ({
	actions: Object.entries(relations).map(([action, relation]) => ({ action, relation }))
});

export const relationsOf = (draft: TypeDraft): Record<string, string> =>
	Object.fromEntries(draft.actions.map((row) => [row.action.trim(), row.relation.trim()]));

/** The same map, whatever the order of its actions. */
export function sameRelations(
	a: Readonly<Record<string, string>>,
	b: Readonly<Record<string, string>>
): boolean {
	const keys = Object.keys(a);
	return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

/** Whether the answer to a save says the type was there before it: saved, not just made. */
export const replacedExisting = (saved: ResourceType) =>
	saved.created_at !== null && saved.created_at !== saved.updated_at;

// ---------------------------------------------------------------------------------------------
// Per-resource permissions
// ---------------------------------------------------------------------------------------------

export interface PermissionForm {
	subject_type: PermissionSubject;
	subject_id: string;
	resource_type: string;
	resource_id: string;
	actions: string[];
}

export type PermissionProblems = Partial<Record<keyof PermissionForm, MessageKey>>;

const SUBJECT_REQUIRED: Readonly<Record<PermissionSubject, MessageKey>> = {
	user: 'rb.tuple.userRequired',
	group: 'rb.tuple.groupRequired',
	role: 'az.grant.roleRequired'
};

/** `*` (every action) or an action name. */
export const actionProblem = (value: string): MessageKey | undefined =>
	value === '*' ? undefined : resourceNameProblem(value);

const typedActions = (form: PermissionForm) =>
	form.actions.map((action) => action.trim()).filter((action) => action !== '');

export function permissionProblems(form: PermissionForm): PermissionProblems {
	const problems: PermissionProblems = {};
	if (!form.subject_id.trim()) problems.subject_id = SUBJECT_REQUIRED[form.subject_type];
	const type = resourceNameProblem(form.resource_type);
	if (type) problems.resource_type = type;
	if (!isResourceId(form.resource_id.trim())) problems.resource_id = 'res.id.invalid';
	const actions = typedActions(form);
	if (actions.length === 0) problems.actions = 'res.perm.actionsRequired';
	else if (actions.some(actionProblem)) problems.actions = 'res.name.invalid';
	return problems;
}

export const permissionInputOf = (
	form: PermissionForm,
	expiresAt: number | null
): ResourcePermissionInput => ({
	subject_type: form.subject_type,
	subject_id: form.subject_id.trim(),
	resource_type: form.resource_type.trim(),
	resource_id: form.resource_id.trim(),
	actions: typedActions(form),
	expires_at: expiresAt
});

export type PermissionState =
	| 'effective'
	| 'expired'
	| 'inactive'
	| 'conditional'
	| 'entitlement'
	| 'unusable';

/** Whether the Check API reads the row, and if not, why. */
export function permissionState(row: ResourcePermission, now = Date.now()): PermissionState {
	if (row.entitlement) return 'entitlement';
	if (row.actions.length === 0) return 'unusable';
	if (!row.active) return 'inactive';
	if (row.expires_at !== null && row.expires_at <= now) return 'expired';
	if (row.conditional) return 'conditional';
	return 'effective';
}

export const STATE_LABEL: Readonly<Record<PermissionState, MessageKey>> = {
	effective: 'res.perm.state.effective',
	expired: 'rb.tuple.expired',
	inactive: 'res.perm.state.inactive',
	conditional: 'res.perm.state.conditional',
	entitlement: 'res.perm.state.entitlement',
	unusable: 'res.perm.state.unusable'
};

// ---------------------------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------------------------

export function resourceRefusal(error: unknown, context: 'type' | 'permission'): AuthzRefusal {
	if (error instanceof ApiError && apiCode(error) !== 'capability_disabled') {
		if (error.status === 409)
			return { key: context === 'type' ? 'res.error.typeChanged' : 'res.error.permissionExists' };
		if (error.status === 403)
			return {
				key: context === 'type' ? 'res.error.typeForbidden' : 'res.error.permissionForbidden'
			};
	}
	return authzRefusal(error);
}

export function resourceRefusalText(
	error: unknown,
	context: 'type' | 'permission',
	translate: (key: MessageKey) => string
): string {
	const refusal = resourceRefusal(error, context);
	return refusal.detail ? `${translate(refusal.key)} (${refusal.detail})` : translate(refusal.key);
}
