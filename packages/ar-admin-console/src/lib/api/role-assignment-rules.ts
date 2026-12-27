/**
 * Role assignment rules for end users (`/api/admin/role-assignment-rules`): a condition on the
 * person signing up (claims from the external provider, the verified flag, the provider) and what
 * happens when it holds (give roles, join groups, refuse). The server applies them when an account
 * is first created by signing in through an external provider (just-in-time provisioning) — not at
 * later sign-ins and not when tokens are issued. Higher priority runs first.
 *
 * A change or a deletion carries the `updated_at` the page read (`expected_updated_at`): the
 * server refuses it with 409 when the rule was changed in between.
 *
 * Times are milliseconds here.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { ApiError, errorFromResponse } from './api-error';
import { stepUpHeaders, withStepUp } from './admin-step-up';
import { ROLE_SCOPE_TYPES, seconds, type RoleScopeType } from './end-user-groups';

export interface RoleRuleAction {
	type: 'assign_role' | 'join_group' | 'set_attribute' | 'deny';
	role_id?: string;
	scope_type?: RoleScopeType;
	scope_target?: string;
	group_id?: string;
	attribute_name?: string;
	attribute_value?: string;
	deny_code?: string;
	deny_description?: string;
}

export interface RoleRule {
	id: string;
	name: string;
	description: string;
	/** The rule's own role: what an `assign_role` action without one gives. */
	role_id: string;
	scope_type: RoleScopeType;
	scope_target: string;
	/** As stored; the page reads what it can draw and keeps the rest as it is. */
	condition: unknown;
	actions: RoleRuleAction[];
	priority: number;
	enabled: boolean;
	stop_processing: boolean;
	valid_from: number | null;
	valid_until: number | null;
	updated_at: number | null;
}

export interface RoleRuleInput {
	name: string;
	description: string;
	role_id: string;
	scope_type: RoleScopeType;
	scope_target: string;
	condition: unknown;
	actions: RoleRuleAction[];
	priority: number;
	enabled: boolean;
	stop_processing: boolean;
	valid_from: number | null;
	valid_until: number | null;
}

export type RoleRuleChanges = Partial<RoleRuleInput>;

/** A person who might sign up, for the try-out. */
export interface RoleRulePerson {
	email?: string;
	email_verified: boolean;
	provider_id?: string;
	idp_claims: Record<string, unknown>;
	user_type?: string;
}

export interface RoleRuleOutcome {
	matched_rules: string[];
	roles: { role_id: string; scope_type: RoleScopeType; scope_target: string }[];
	groups: string[];
	denied: boolean;
	deny_description: string;
}

export interface RoleRulesClient {
	/** Every rule of the tenant, highest priority first. */
	list(signal?: AbortSignal): Promise<RoleRule[]>;
	/** 404 when there is no such rule. */
	get(ruleId: string, signal?: AbortSignal): Promise<RoleRule>;
	/** A name already used answers 409; a role the admin may not give 403. */
	create(input: RoleRuleInput): Promise<{ id: string }>;
	/**
	 * `expected`: the rule's `updated_at` as read. Changed elsewhere since then answers 409.
	 * Answers the rule's new `updated_at`, for the next change from the same page.
	 */
	update(
		ruleId: string,
		changes: RoleRuleChanges,
		expected?: number | null
	): Promise<{ updated_at: number | null }>;
	/** `expected` as for `update`. */
	remove(ruleId: string, expected?: number | null): Promise<void>;
	/** What the rules that are on would do for a person. Takes `admin:roles:write`. */
	evaluate(person: RoleRulePerson): Promise<RoleRuleOutcome>;
}

type Row = Record<string, unknown>;

const PAGE_SIZE = 100;

const record = (value: unknown): Row =>
	value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const rows = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const number = (value: unknown): number => {
	const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
	return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : 0;
};
const msOf = (value: unknown): number | null => (number(value) > 0 ? number(value) * 1000 : null);
const scopeOf = (value: unknown): RoleScopeType =>
	ROLE_SCOPE_TYPES.includes(value as RoleScopeType) ? (value as RoleScopeType) : 'global';

export function ruleFromRow(value: unknown): RoleRule {
	const row = record(value);
	return {
		id: text(row.id),
		name: text(row.name),
		description: text(row.description),
		role_id: text(row.role_id),
		scope_type: scopeOf(row.scope_type),
		scope_target: text(row.scope_target),
		condition: row.condition ?? null,
		actions: rows(row.actions) as RoleRuleAction[],
		priority: number(row.priority),
		enabled: row.is_active === true || row.is_active === 1,
		stop_processing: row.stop_processing === true || row.stop_processing === 1,
		valid_from: msOf(row.valid_from),
		valid_until: msOf(row.valid_until),
		updated_at: msOf(row.updated_at)
	};
}

/** Highest priority first, as the rules run; names break the tie. */
export const byPriority = (a: RoleRule, b: RoleRule) =>
	b.priority - a.priority || a.name.localeCompare(b.name);

export function bodyOf(changes: RoleRuleChanges): Row {
	const { enabled, valid_from, valid_until, ...rest } = changes;
	return {
		...rest,
		...(enabled !== undefined ? { is_active: enabled } : {}),
		...(valid_from !== undefined ? { valid_from: seconds(valid_from) } : {}),
		...(valid_until !== undefined ? { valid_until: seconds(valid_until) } : {})
	};
}

async function readJson(response: Response): Promise<Row> {
	if (!response.ok) throw await errorFromResponse(response);
	if (response.status === 204) return {};
	return record(await response.json().catch(() => ({})));
}

export function httpRoleRules(tenantId: string): RoleRulesClient {
	const base = `${API_BASE_URL}/api/admin/role-assignment-rules`;
	const ruleUrl = (ruleId: string) => `${base}/${encodeURIComponent(ruleId)}`;
	const write = (url: string, method: string, body?: unknown) =>
		withStepUp(
			async (receipt) =>
				readJson(
					await adminFetch(url, {
						method,
						tenantId,
						headers: stepUpHeaders(receipt),
						...(body === undefined
							? {}
							: { includeJsonContentType: true, body: JSON.stringify(body) })
					})
				),
			undefined,
			{ tenantId }
		);

	const list = async (signal?: AbortSignal) => {
		// By id, so a row moving between pages while they are read is not listed twice.
		const byId = new Map<string, RoleRule>();
		for (let offset = 0; ; offset += PAGE_SIZE) {
			const body = await readJson(
				await adminFetch(`${base}?limit=${PAGE_SIZE}&offset=${offset}`, { signal, tenantId })
			);
			const page = rows(body.rules).map(ruleFromRow);
			for (const rule of page) byId.set(rule.id, rule);
			if (page.length < PAGE_SIZE || offset + PAGE_SIZE >= number(body.total)) break;
		}
		// A rule always has an action; a row without one is not a role rule (a server that still
		// lists the identity-mapping provisioning rules of the same table).
		return [...byId.values()].filter((rule) => rule.actions.length > 0).sort(byPriority);
	};

	return {
		list,
		async get(ruleId, signal) {
			const found = (await list(signal)).find((rule) => rule.id === ruleId);
			if (!found) throw new ApiError(404, 'not_found', 'Rule not found');
			return found;
		},
		async create(input) {
			const body = await write(base, 'POST', bodyOf(input));
			return { id: text(body.id) };
		},
		async update(ruleId, changes, expected) {
			const body = await write(ruleUrl(ruleId), 'PUT', {
				...bodyOf(changes),
				...(expected ? { expected_updated_at: seconds(expected) } : {})
			});
			return { updated_at: msOf(body.updated_at) };
		},
		async remove(ruleId, expected) {
			const query = expected ? `?expected_updated_at=${seconds(expected)}` : '';
			await write(`${ruleUrl(ruleId)}${query}`, 'DELETE');
		},
		async evaluate(person) {
			const body = await readJson(
				await adminFetch(`${base}/evaluate`, {
					method: 'POST',
					tenantId,
					includeJsonContentType: true,
					body: JSON.stringify({ context: person })
				})
			);
			return {
				matched_rules: rows(body.matched_rules).map(text),
				roles: rows(body.final_roles).map((item) => {
					const role = record(item);
					return {
						role_id: text(role.role_id),
						scope_type: scopeOf(role.scope_type),
						scope_target: text(role.scope_target)
					};
				}),
				groups: rows(body.final_groups).map(text),
				denied: body.denied === true,
				deny_description: text(body.deny_description) || text(body.deny_code)
			};
		}
	};
}
