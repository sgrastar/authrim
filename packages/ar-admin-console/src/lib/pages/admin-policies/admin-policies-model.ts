/**
 * What the admin may do on the admin policy pages, the form's draft, what is checked before
 * anything is sent, and which fields a save sends.
 */
import { hasPermission, type AdminAccess } from '#lib/access/access.js';
import type {
	AdminPolicy,
	AdminPolicyEffect,
	AdminPolicyInput,
	AdminPolicyPatch
} from '#lib/api/admin-policies.js';
import { StepUpCancelledError } from '#lib/api/admin-step-up.js';
import { ApiError, ReleasePausedError } from '#lib/api/api-error.js';
import type { MessageKey } from '#lib/i18n/i18n.svelte.js';
import { sameValue } from '#lib/ui/save/draft.svelte.js';

export interface AdminPoliciesAccess {
	/** See the policies (`admin:admin_roles:read`, which every route of this API asks for). */
	read: boolean;
	/** Create, change, switch on and off (`admin:admin_roles:write`). */
	write: boolean;
	/** Delete: the route asks `admin:admin_roles:delete`, the handler also `…:write`. */
	remove: boolean;
}

export function adminPoliciesAccess(access: AdminAccess | null): AdminPoliciesAccess {
	const has = (permission: string) => access !== null && hasPermission(access, permission);
	// A platform page: the default tenant these belong to is named only to a platform admin who
	// may list administrators.
	const read =
		access !== null &&
		access.platform &&
		has('admin:admin_users:read') &&
		has('admin:admin_roles:read');
	const write = read && has('admin:admin_roles:write');
	return { read, write, remove: write && has('admin:admin_roles:delete') };
}

export interface AdminPolicyDraft {
	name: string;
	displayName: string;
	description: string;
	effect: AdminPolicyEffect;
	priority: number | null;
	resourcePattern: string;
	actions: string[];
	/** JSON text; empty means no conditions. */
	conditions: string;
}

export const emptyDraft = (): AdminPolicyDraft => ({
	name: '',
	displayName: '',
	description: '',
	effect: 'allow',
	priority: 0,
	resourcePattern: '',
	actions: ['*'],
	conditions: ''
});

export const conditionsText = (conditions: Record<string, unknown>): string =>
	Object.keys(conditions).length === 0 ? '' : JSON.stringify(conditions, null, 2);

export const draftOf = (policy: AdminPolicy): AdminPolicyDraft => ({
	name: policy.name,
	displayName: policy.displayName ?? '',
	description: policy.description ?? '',
	effect: policy.effect,
	priority: policy.priority,
	resourcePattern: policy.resourcePattern,
	actions: [...policy.actions],
	conditions: conditionsText(policy.conditions)
});

export interface AdminPolicyProblems {
	name?: MessageKey;
	priority?: MessageKey;
	resourcePattern?: MessageKey;
	actions?: MessageKey;
	conditions?: MessageKey;
}

/** The conditions the text stands for, or null when it is not a JSON object. */
export function parseConditions(text: string): Record<string, unknown> | null {
	if (text.trim() === '') return {};
	try {
		const value: unknown = JSON.parse(text);
		return value !== null && typeof value === 'object' && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

export function checkDraft(
	draft: AdminPolicyDraft,
	creating: boolean
): { input: AdminPolicyInput | null; problems: AdminPolicyProblems } {
	const problems: AdminPolicyProblems = {};
	const name = draft.name.trim();
	const resourcePattern = draft.resourcePattern.trim();
	const actions = draft.actions.map((action) => action.trim()).filter(Boolean);
	const conditions = parseConditions(draft.conditions);
	if (creating && !name) problems.name = 'apo.problem.name';
	if (!resourcePattern) problems.resourcePattern = 'apo.problem.resource';
	if (draft.priority === null || !Number.isInteger(draft.priority)) {
		problems.priority = 'apo.problem.priority';
	}
	if (actions.length === 0) problems.actions = 'apo.problem.actions';
	if (conditions === null) problems.conditions = 'apo.problem.conditions';
	if (Object.keys(problems).length > 0) return { input: null, problems };
	return {
		input: {
			name,
			displayName: draft.displayName.trim(),
			description: draft.description.trim(),
			effect: draft.effect,
			priority: draft.priority as number,
			resourcePattern,
			actions,
			conditions: conditions as Record<string, unknown>
		},
		problems
	};
}

/** Only what differs from the policy as read, so a save does not write back what was not touched. */
export function changesOf(policy: AdminPolicy, input: AdminPolicyInput): AdminPolicyPatch {
	const before = {
		displayName: policy.displayName ?? '',
		description: policy.description ?? '',
		effect: policy.effect,
		priority: policy.priority,
		resourcePattern: policy.resourcePattern,
		actions: policy.actions,
		conditions: policy.conditions
	};
	return Object.fromEntries(
		(Object.keys(before) as (keyof typeof before)[])
			.filter((key) => !sameValue(before[key], input[key]))
			.map((key) => [key, input[key]])
	);
}

export function adminPolicyErrorKey(error: unknown): MessageKey {
	if (error instanceof StepUpCancelledError) return 'apo.error.cancelled';
	if (error instanceof ReleasePausedError) return 'common.releasePaused';
	if (error instanceof ApiError) {
		if (error.capabilityDisabled) return 'apo.error.capabilityOff';
		if (error.status === 400) return 'apo.error.invalid';
		if (error.status === 403) return 'apo.error.forbidden';
		if (error.status === 404) return 'apo.error.notFound';
		if (error.status === 409) return 'apo.error.conflict';
	}
	return 'apo.error.generic';
}
