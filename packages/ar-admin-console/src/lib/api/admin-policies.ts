/**
 * Admin policies (`/api/admin/admin-policies`): the tenant's rules that allow or deny an
 * administrator an action on a resource pattern. The API stores them and uses them only in its
 * evaluate and simulate routes. A built-in (system) policy refuses every change.
 *
 * The API answers in snake_case and keeps no version of a policy.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { errorFromResponse } from './api-error';

export type AdminPolicyEffect = 'allow' | 'deny';

export interface AdminPolicy {
	id: string;
	name: string;
	displayName: string | null;
	description: string | null;
	effect: AdminPolicyEffect;
	/** Higher first in the list. */
	priority: number;
	resourcePattern: string;
	actions: string[];
	/** Stored as sent: the API does not check the shape. */
	conditions: Record<string, unknown>;
	active: boolean;
	system: boolean;
	createdAt: number;
	updatedAt: number;
}

export interface AdminPolicyInput {
	name: string;
	displayName: string;
	description: string;
	effect: AdminPolicyEffect;
	priority: number;
	resourcePattern: string;
	actions: string[];
	conditions: Record<string, unknown>;
}

/** What can be changed afterwards: the name cannot. An empty text clears it. */
export type AdminPolicyPatch = Partial<Omit<AdminPolicyInput, 'name'>>;

export interface AdminPolicyListQuery {
	activeOnly?: boolean;
	limit: number;
	offset: number;
}

export interface AdminPolicyList {
	items: AdminPolicy[];
	total: number;
}

export interface AdminPoliciesClient {
	list(query: AdminPolicyListQuery, signal?: AbortSignal): Promise<AdminPolicyList>;
	get(policyId: string, signal?: AbortSignal): Promise<AdminPolicy>;
	/** A name already used answers 409. A new policy starts active. */
	create(input: AdminPolicyInput): Promise<AdminPolicy>;
	update(policyId: string, patch: AdminPolicyPatch): Promise<AdminPolicy>;
	setActive(policyId: string, active: boolean): Promise<AdminPolicy>;
	remove(policyId: string): Promise<void>;
}

type Row = Record<string, unknown>;

const record = (value: unknown): Row =>
	value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const textOrNull = (value: unknown): string | null =>
	typeof value === 'string' && value !== '' ? value : null;
/** PostgreSQL may answer a BIGINT as text. */
const count = (value: unknown): number => (Number.isFinite(Number(value)) ? Number(value) : 0);

export function adminPolicyFromRow(value: unknown): AdminPolicy {
	const row = record(value);
	return {
		id: text(row.id),
		name: text(row.name),
		displayName: textOrNull(row.display_name),
		description: textOrNull(row.description),
		effect: row.effect === 'deny' ? 'deny' : 'allow',
		priority: count(row.priority),
		resourcePattern: text(row.resource_pattern),
		actions: Array.isArray(row.actions)
			? row.actions.filter((action): action is string => typeof action === 'string')
			: [],
		conditions: record(row.conditions),
		active: row.is_active === true,
		system: row.is_system === true,
		createdAt: count(row.created_at),
		updatedAt: count(row.updated_at)
	};
}

/** The request fields for what is given; `name` only on create. */
function body(patch: AdminPolicyPatch): Row {
	return {
		...(patch.displayName !== undefined ? { display_name: patch.displayName } : {}),
		...(patch.description !== undefined ? { description: patch.description } : {}),
		...(patch.effect !== undefined ? { effect: patch.effect } : {}),
		...(patch.priority !== undefined ? { priority: patch.priority } : {}),
		...(patch.resourcePattern !== undefined ? { resource_pattern: patch.resourcePattern } : {}),
		...(patch.actions !== undefined ? { actions: patch.actions } : {}),
		...(patch.conditions !== undefined ? { conditions: patch.conditions } : {})
	};
}

async function readJson(response: Response): Promise<Row> {
	if (!response.ok) throw await errorFromResponse(response);
	return record(await response.json().catch(() => ({})));
}

export function httpAdminPolicies(tenantId?: string): AdminPoliciesClient {
	const base = `${API_BASE_URL}/api/admin/admin-policies`;
	const policyUrl = (id: string) => `${base}/${encodeURIComponent(id)}`;
	const get = async (url: string, signal?: AbortSignal) =>
		readJson(await adminFetch(url, { signal, tenantId }));
	const send = async (url: string, method: string, payload?: Row) =>
		readJson(
			await adminFetch(url, {
				method,
				tenantId,
				...(payload ? { includeJsonContentType: true, body: JSON.stringify(payload) } : {})
			})
		);

	return {
		async list(query, signal) {
			const params = new URLSearchParams({
				limit: String(query.limit),
				offset: String(query.offset)
			});
			if (query.activeOnly) params.set('active_only', 'true');
			const answer = await get(`${base}?${params}`, signal);
			const items = Array.isArray(answer.items) ? answer.items.map(adminPolicyFromRow) : [];
			return { items, total: count(answer.total) };
		},
		async get(policyId, signal) {
			return adminPolicyFromRow(await get(policyUrl(policyId), signal));
		},
		async create(input) {
			return adminPolicyFromRow(
				await send(base, 'POST', {
					name: input.name,
					// An empty text is left out: the API then stores none.
					...body({
						...input,
						displayName: input.displayName || undefined,
						description: input.description || undefined
					})
				})
			);
		},
		async update(policyId, patch) {
			return adminPolicyFromRow(await send(policyUrl(policyId), 'PATCH', body(patch)));
		},
		async setActive(policyId, active) {
			return adminPolicyFromRow(
				await send(`${policyUrl(policyId)}/${active ? 'activate' : 'deactivate'}`, 'POST')
			);
		},
		async remove(policyId) {
			await send(policyUrl(policyId), 'DELETE');
		}
	};
}
