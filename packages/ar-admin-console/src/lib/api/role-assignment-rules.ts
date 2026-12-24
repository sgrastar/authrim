/**
 * Role assignment rules for end users (`/api/admin/role-assignment-rules`): a condition on the
 * person signing up (claims from the external provider, the verified flag, the provider) and what
 * happens when it holds (give roles, join groups, refuse). The server applies them when an account
 * is first created by signing in through an external provider (just-in-time provisioning) — not at
 * later sign-ins and not when tokens are issued. Higher priority runs first.
 *
 * The API reads a rule as always on (`is_active: true`), so which rules are on is read from the
 * list's `is_active` filter: all rules first, then those that are on. The table also holds identity-mapping provisioning rules (they have
 * no actions); those are not listed here.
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
	/** Changed elsewhere meanwhile answers 409. */
	update(ruleId: string, changes: RoleRuleChanges): Promise<void>;
	remove(ruleId: string): Promise<void>;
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

export function ruleFromRow(value: unknown, enabled: boolean): RoleRule {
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
		enabled,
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
		withStepUp(async (receipt) =>
			readJson(
				await adminFetch(url, {
					method,
					tenantId,
					headers: stepUpHeaders(receipt),
					...(body === undefined
						? {}
						: { includeJsonContentType: true, body: JSON.stringify(body) })
				})
			)
		);

	async function scan(onlyOn: boolean, signal?: AbortSignal): Promise<RoleRule[]> {
		const filter = onlyOn ? 'is_active=true&' : '';
		const found: RoleRule[] = [];
		for (let offset = 0; ; offset += PAGE_SIZE) {
			const body = await readJson(
				await adminFetch(`${base}?${filter}limit=${PAGE_SIZE}&offset=${offset}`, {
					signal,
					tenantId
				})
			);
			const page = rows(body.rules).map((row) => ruleFromRow(row, onlyOn));
			found.push(...page);
			if (page.length < PAGE_SIZE || offset + PAGE_SIZE >= number(body.total)) return found;
		}
	}

	const list = async (signal?: AbortSignal) => {
		// One after the other, the later answer winning: a rule switched on or off in between is
		// listed once, with the state the second scan saw (scanning "on" and "off" instead could
		// show it twice, or not at all). By id, so a row moving between pages is not doubled either.
		const byId = new Map<string, RoleRule>();
		for (const rule of await scan(false, signal)) byId.set(rule.id, rule);
		for (const rule of await scan(true, signal)) byId.set(rule.id, rule);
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
		async update(ruleId, changes) {
			await write(ruleUrl(ruleId), 'PUT', bodyOf(changes));
		},
		async remove(ruleId) {
			await write(ruleUrl(ruleId), 'DELETE');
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
