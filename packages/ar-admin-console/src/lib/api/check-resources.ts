/**
 * What end-user authorization protects, as the Check API reads it:
 *
 * - Resource types (`/api/admin/check-resource-types`): for each kind of resource, the relation
 *   (ReBAC) that allows each action. Used when an application asks with the user's own access
 *   token, which names only the action and the resource.
 * - Registered resources (`/api/admin/check-resources`, read only here): the owner, group and
 *   attributes the application's server registered with a Check API key.
 * - Per-resource permissions (`/api/admin/resource-permissions`): actions on one resource given to
 *   a user, a group or a role. Always evaluated by the Check API; there is no update, only add
 *   and delete.
 *
 * Reading needs `admin:roles:read`. Changing a type also takes a tenant administrator
 * (`admin:roles:write`, deleting `admin:roles:delete`); per-resource permissions take
 * `admin:roles:write` for adding and deleting. Times are milliseconds here; the permissions API
 * uses seconds.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { stepUpHeaders, withStepUp } from './admin-step-up';
import { errorFromResponse } from './api-error';
import { MalformedResponseError, msOrNull } from './end-user-groups';

export interface ResourceType {
	resource_type: string;
	/** Action → the relation that allows it. */
	relations: Record<string, string>;
	/** Set once, when the type is made: equal to `updated_at` until the type is saved again. */
	created_at: number | null;
	updated_at: number | null;
	/** The server's revision of the type as read; sent back with a save or a deletion. */
	revision_token?: string | null;
}

export interface RegisteredResource {
	resource_type: string;
	resource_id: string;
	owner_id: string | null;
	group_id: string | null;
	attributes: Record<string, unknown> | null;
	/** Attributes are stored but the API could not read them. */
	attributes_invalid: boolean;
	updated_at: number | null;
}

export const PERMISSION_SUBJECTS = ['user', 'group', 'role'] as const;
export type PermissionSubject = (typeof PERMISSION_SUBJECTS)[number];

export interface ResourcePermission {
	id: string;
	/** `account`: only on an entitlement (below). */
	subject_type: PermissionSubject | 'account';
	subject_id: string;
	resource_type: string;
	resource_id: string;
	/** Action names; `*` is every action. */
	actions: string[];
	/** Set through the API only. The Check API does not evaluate it: such a row allows nothing. */
	conditional: boolean;
	/**
	 * An entitlement that provisioning rules keep in the same table (it has no actions). The API
	 * lists it too without saying so; the Check API reads nothing from it, and it is not deleted
	 * here.
	 */
	entitlement: boolean;
	active: boolean;
	expires_at: number | null;
	created_at: number | null;
}

export interface ResourcePermissionInput {
	subject_type: PermissionSubject;
	subject_id: string;
	resource_type: string;
	resource_id: string;
	actions: string[];
	/** Milliseconds; null for no end. */
	expires_at: number | null;
}

export interface CursorPage<T> {
	items: T[];
	next: string | null;
}

export interface RegisteredResourceQuery {
	/** Exact matches: the API has no partial search. */
	resource_type?: string;
	resource_id?: string;
	cursor?: string;
	limit?: number;
}

export interface ResourcePermissionQuery {
	resource_type?: string;
	subject_type?: PermissionSubject;
	/** From 1. */
	page?: number;
	limit?: number;
}

export interface CheckResourcesClient {
	listTypes(
		query?: { cursor?: string; limit?: number },
		signal?: AbortSignal
	): Promise<CursorPage<ResourceType>>;
	getType(resourceType: string, signal?: AbortSignal): Promise<ResourceType>;
	/**
	 * Creates the type or replaces its whole map. `lastCheck` runs right before each send (after
	 * a step-up prompt too): when it throws, nothing is written. `expected`: the `revision_token`
	 * read, or `null` for "there is no such type yet"; the server answers 409 when what is stored
	 * is something else. Left out, the write applies to whatever is stored.
	 */
	putType(
		resourceType: string,
		relations: Record<string, string>,
		lastCheck?: () => Promise<void>,
		expected?: string | null
	): Promise<ResourceType>;
	/** `expected` as for `putType` (a token only). */
	removeType(resourceType: string, expected?: string | null): Promise<void>;
	listResources(
		query?: RegisteredResourceQuery,
		signal?: AbortSignal
	): Promise<CursorPage<RegisteredResource>>;
	listPermissions(
		query?: ResourcePermissionQuery,
		signal?: AbortSignal
	): Promise<{ items: ResourcePermission[]; total: number }>;
	/** The active permissions on one resource (expired ones included). */
	permissionsOn(
		resourceType: string,
		resourceId: string,
		signal?: AbortSignal
	): Promise<ResourcePermission[]>;
	/** One row per subject and resource: a second one answers 409. */
	createPermission(input: ResourcePermissionInput): Promise<void>;
	removePermission(permissionId: string): Promise<void>;
}

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row =>
	value !== null && typeof value === 'object' && !Array.isArray(value);
const record = (value: unknown): Row => (isRow(value) ? value : {});
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const strings = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

function list(body: Row, key: string): unknown[] {
	const value = body[key];
	if (!Array.isArray(value)) throw new MalformedResponseError(`${key} is missing`);
	return value;
}

export function resourceTypeFromRow(value: unknown): ResourceType {
	const row = record(value);
	if (!text(row.resource_type)) throw new MalformedResponseError('resource_type is missing');
	return {
		resource_type: text(row.resource_type),
		relations: Object.fromEntries(
			Object.entries(record(row.relations)).filter(
				(entry): entry is [string, string] => typeof entry[1] === 'string'
			)
		),
		created_at: msOrNull(row.created_at),
		updated_at: msOrNull(row.updated_at),
		revision_token: text(row.revision_token) || null
	};
}

export function registeredResourceFromRow(value: unknown): RegisteredResource {
	const row = record(value);
	return {
		resource_type: text(row.resource_type),
		resource_id: text(row.resource_id),
		owner_id: text(row.owner_id) || null,
		group_id: text(row.group_id) || null,
		attributes: isRow(row.attributes) ? row.attributes : null,
		attributes_invalid: row.attributes_invalid === true,
		updated_at: msOrNull(row.updated_at)
	};
}

export function permissionFromRow(value: unknown): ResourcePermission {
	const row = record(value);
	const subject = PERMISSION_SUBJECTS.find((kind) => kind === row.subject_type);
	if (!text(row.id)) throw new MalformedResponseError('id is missing');
	return {
		id: text(row.id),
		subject_type: subject ?? 'account',
		subject_id: text(row.subject_id),
		resource_type: text(row.resource_type),
		resource_id: text(row.resource_id),
		actions: strings(row.actions),
		conditional: row.condition !== undefined && row.condition !== null,
		// The API refuses a permission without actions, so a row without any is an entitlement.
		entitlement: !subject || (Array.isArray(row.actions) && row.actions.length === 0),
		active: row.is_active !== false,
		expires_at: msOrNull(row.expires_at),
		created_at: msOrNull(row.created_at)
	};
}

async function readJson(response: Response): Promise<Row> {
	if (!response.ok) throw await errorFromResponse(response);
	try {
		return record(await response.json());
	} catch {
		throw new MalformedResponseError('not JSON');
	}
}

function search(params: Record<string, string | number | undefined>): string {
	const query = new URLSearchParams();
	for (const [key, value] of Object.entries(params))
		if (value !== undefined && value !== '') query.set(key, String(value));
	const joined = query.toString();
	return joined ? `?${joined}` : '';
}

export function httpCheckResources(tenantId: string): CheckResourcesClient {
	const base = `${API_BASE_URL}/api/admin`;
	const types = `${base}/check-resource-types`;
	const permissions = `${base}/resource-permissions`;
	const get = async (url: string, signal?: AbortSignal) =>
		readJson(await adminFetch(url, { signal, tenantId }));
	const write = (url: string, method: string, body?: unknown, lastCheck?: () => Promise<void>) =>
		withStepUp(
			async (receipt) => {
				await lastCheck?.();
				return readJson(
					await adminFetch(url, {
						method,
						tenantId,
						headers: stepUpHeaders(receipt),
						...(body === undefined
							? {}
							: { includeJsonContentType: true, body: JSON.stringify(body) })
					})
				);
			},
			undefined,
			{ tenantId }
		);
	const typeUrl = (resourceType: string) => `${types}/${encodeURIComponent(resourceType)}`;
	return {
		async listTypes({ cursor, limit } = {}, signal) {
			const body = await get(`${types}${search({ cursor, limit })}`, signal);
			return {
				items: list(body, 'resource_types').map(resourceTypeFromRow),
				next: text(body.next_cursor) || null
			};
		},
		async getType(resourceType, signal) {
			return resourceTypeFromRow(await get(typeUrl(resourceType), signal));
		},
		async putType(resourceType, relations, lastCheck, expected) {
			return resourceTypeFromRow(
				await write(
					typeUrl(resourceType),
					'PUT',
					{ relations, ...(expected === undefined ? {} : { expected_revision_token: expected }) },
					lastCheck
				)
			);
		},
		async removeType(resourceType, expected) {
			await write(
				`${typeUrl(resourceType)}${search({ expected_revision_token: expected ?? undefined })}`,
				'DELETE'
			);
		},
		async listResources({ resource_type, resource_id, cursor, limit } = {}, signal) {
			const body = await get(
				`${base}/check-resources${search({ resource_type, resource_id, cursor, limit })}`,
				signal
			);
			return {
				items: list(body, 'resources').map(registeredResourceFromRow),
				next: text(body.next_cursor) || null
			};
		},
		async listPermissions({ resource_type, subject_type, page = 1, limit = 20 } = {}, signal) {
			const body = await get(
				`${permissions}${search({ resource_type, subject_type, limit, offset: (page - 1) * limit })}`,
				signal
			);
			const items = list(body, 'permissions').map(permissionFromRow);
			const total = Number(body.total);
			return { items, total: Number.isFinite(total) ? total : items.length };
		},
		async permissionsOn(resourceType, resourceId, signal) {
			const body = await get(
				`${permissions}/resource/${encodeURIComponent(resourceType)}/${encodeURIComponent(resourceId)}`,
				signal
			);
			return list(body, 'permissions').map(permissionFromRow);
		},
		async createPermission(input) {
			await write(permissions, 'POST', {
				subject_type: input.subject_type,
				subject_id: input.subject_id,
				resource_type: input.resource_type,
				resource_id: input.resource_id,
				actions: input.actions,
				...(input.expires_at === null ? {} : { expires_at: Math.floor(input.expires_at / 1000) })
			});
		},
		async removePermission(permissionId) {
			await write(`${permissions}/${encodeURIComponent(permissionId)}`, 'DELETE');
		}
	};
}
