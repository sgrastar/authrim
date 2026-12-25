/**
 * Relationships between administrators and what they manage (`/api/admin/admin-relationships`)
 * and the relationship types they can have (`/api/admin/admin-rebac-definitions`). Separate from
 * the end users' ReBAC.
 *
 * One client per tenant (`httpAdminRelationships(tenantId)`). Times are epoch milliseconds. The
 * relationships list leaves out the ones that have ended. A relationship cannot be changed, only
 * created and deleted; a system relationship type cannot be changed or deleted.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { errorFromResponse } from './api-error';

export const PERMISSION_LEVELS = ['full', 'limited', 'read_only'] as const;
export type PermissionLevel = (typeof PERMISSION_LEVELS)[number];

/** The kind of end the API takes when none is given, and the only one it checks to exist. */
export const ADMIN_USER_TYPE = 'admin_user';

export interface AdminRelationshipType {
	id: string;
	relation_name: string;
	display_name: string | null;
	description: string | null;
	priority: number;
	is_system: boolean;
}

export interface AdminRelationship {
	id: string;
	relationship_type: string;
	from_type: string;
	from_id: string;
	to_type: string;
	to_id: string;
	permission_level: PermissionLevel | null;
	is_transitive: boolean;
	is_bidirectional: boolean;
	expires_at: number | null;
}

export interface RelationshipTypeInput {
	relation_name: string;
	display_name?: string;
	description?: string;
	priority?: number;
}

/** What `PATCH` takes: the name of a type cannot change. An empty string clears a text. */
export interface RelationshipTypePatch {
	display_name?: string;
	description?: string;
	priority?: number;
}

export interface AdminRelationshipInput {
	relationship_type: string;
	from_type: string;
	from_id: string;
	to_type: string;
	to_id: string;
	permission_level: PermissionLevel;
	is_transitive: boolean;
	is_bidirectional: boolean;
	/** When it ends; omitted, it does not end. */
	expires_at?: number;
}

export interface RelationshipQuery {
	type?: string;
	limit: number;
	offset: number;
}

export interface RelationshipList {
	items: AdminRelationship[];
	total: number;
}

export interface AdminRelationshipsClient {
	/** Every type, the system ones included (the API does not page them unless asked). */
	listTypes(signal?: AbortSignal): Promise<AdminRelationshipType[]>;
	/** A name already used answers 409. */
	createType(input: RelationshipTypeInput): Promise<void>;
	updateType(typeId: string, patch: RelationshipTypePatch): Promise<void>;
	/** Relationships of this type stay. */
	deleteType(typeId: string): Promise<void>;
	list(query: RelationshipQuery, signal?: AbortSignal): Promise<RelationshipList>;
	/** A same relationship still running answers 409; an unknown administrator answers 404. */
	create(input: AdminRelationshipInput): Promise<void>;
	remove(relationshipId: string): Promise<void>;
}

type Row = Record<string, unknown>;

const record = (value: unknown): Row =>
	value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const textOrNull = (value: unknown): string | null =>
	typeof value === 'string' && value !== '' ? value : null;
/** A number, also as a string (PostgreSQL returns BIGINT as text). */
const numberOrNull = (value: unknown): number | null => {
	if (typeof value !== 'number' && typeof value !== 'string') return null;
	const read = Number(value);
	return value !== '' && Number.isFinite(read) ? read : null;
};
const rows = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const flag = (value: unknown): boolean => value === true || value === 1 || value === '1';

export function relationshipTypeFromRow(value: unknown): AdminRelationshipType {
	const row = record(value);
	return {
		id: text(row.id),
		relation_name: text(row.relation_name),
		display_name: textOrNull(row.display_name),
		description: textOrNull(row.description),
		priority: numberOrNull(row.priority) ?? 0,
		is_system: flag(row.is_system)
	};
}

export function relationshipFromRow(value: unknown): AdminRelationship {
	const row = record(value);
	const level = PERMISSION_LEVELS.find((entry) => entry === row.permission_level);
	return {
		id: text(row.id),
		relationship_type: text(row.relationship_type),
		from_type: text(row.from_type),
		from_id: text(row.from_id),
		to_type: text(row.to_type),
		to_id: text(row.to_id),
		permission_level: level ?? null,
		is_transitive: flag(row.is_transitive),
		is_bidirectional: flag(row.is_bidirectional),
		expires_at: numberOrNull(row.expires_at)
	};
}

async function readJson(response: Response): Promise<Row> {
	if (!response.ok) throw await errorFromResponse(response);
	if (response.status === 204) return {};
	return record(await response.json().catch(() => ({})));
}

export function httpAdminRelationships(tenantId: string): AdminRelationshipsClient {
	const types = `${API_BASE_URL}/api/admin/admin-rebac-definitions`;
	const relationships = `${API_BASE_URL}/api/admin/admin-relationships`;
	const one = (base: string, id: string) => `${base}/${encodeURIComponent(id)}`;
	const get = async (url: string, signal?: AbortSignal) =>
		readJson(await adminFetch(url, { signal, tenantId }));
	const write = async (url: string, method: string, body?: unknown) => {
		await readJson(
			await adminFetch(url, {
				method,
				tenantId,
				...(body === undefined ? {} : { includeJsonContentType: true, body: JSON.stringify(body) })
			})
		);
	};

	return {
		async listTypes(signal) {
			const body = await get(types, signal);
			return rows(body.items).map(relationshipTypeFromRow);
		},
		createType(input) {
			const display = input.display_name?.trim();
			const description = input.description?.trim();
			return write(types, 'POST', {
				relation_name: input.relation_name.trim(),
				...(display ? { display_name: display } : {}),
				...(description ? { description } : {}),
				...(input.priority !== undefined ? { priority: input.priority } : {})
			});
		},
		updateType(typeId, patch) {
			return write(one(types, typeId), 'PATCH', {
				...(patch.display_name !== undefined ? { display_name: patch.display_name.trim() } : {}),
				...(patch.description !== undefined ? { description: patch.description.trim() } : {}),
				...(patch.priority !== undefined ? { priority: patch.priority } : {})
			});
		},
		deleteType: (typeId) => write(one(types, typeId), 'DELETE'),
		async list(query, signal) {
			const params = new URLSearchParams({
				limit: String(query.limit),
				offset: String(query.offset)
			});
			if (query.type) params.set('type', query.type);
			const body = await get(`${relationships}?${params}`, signal);
			return {
				items: rows(body.items).map(relationshipFromRow),
				total: numberOrNull(body.total) ?? 0
			};
		},
		create(input) {
			return write(relationships, 'POST', {
				relationship_type: input.relationship_type,
				from_type: input.from_type.trim() || ADMIN_USER_TYPE,
				from_id: input.from_id.trim(),
				to_type: input.to_type.trim() || ADMIN_USER_TYPE,
				to_id: input.to_id.trim(),
				permission_level: input.permission_level,
				is_transitive: input.is_transitive,
				is_bidirectional: input.is_bidirectional,
				...(input.expires_at !== undefined ? { expires_at: input.expires_at } : {})
			});
		},
		remove: (relationshipId) => write(one(relationships, relationshipId), 'DELETE')
	};
}
