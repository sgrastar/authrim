/**
 * Admin attribute definitions (`/api/admin/admin-attributes`): the attributes administrators can
 * carry (department, clearance level…) for attribute-based access control. The values held by one
 * administrator are a separate API and are not handled here.
 *
 * The API answers in snake_case. Attributes belong to a tenant; the console passes the
 * deployment's default tenant, where the platform administrators are. System attributes are
 * listed with `include_system` and cannot be changed or deleted.
 *
 * `PATCH` takes only what changes; `null` clears a text or a limit. Name and type are fixed once
 * an attribute is created. The API does not check the rules (values, limits, pattern) itself.
 */
import { API_BASE_URL, adminFetch } from './admin-request';
import { errorFromResponse } from './api-error';

export const ADMIN_ATTRIBUTE_TYPES = [
	'string',
	'enum',
	'number',
	'boolean',
	'date',
	'array'
] as const;
export type AdminAttributeType = (typeof ADMIN_ATTRIBUTE_TYPES)[number];

/** The API's largest page; a shorter page is the last one. */
export const ATTRIBUTE_PAGE_SIZE = 500;
/** A cap so the list can never loop forever. */
export const ATTRIBUTE_MAX_PAGES = 50;

export interface AdminAttributeDefinition {
	id: string;
	name: string;
	displayName: string | null;
	description: string | null;
	/** One of `ADMIN_ATTRIBUTE_TYPES`; kept as sent if the API names another. */
	type: string;
	allowedValues: string[];
	minValue: number | null;
	maxValue: number | null;
	regexPattern: string | null;
	required: boolean;
	multiValued: boolean;
	system: boolean;
}

export interface AdminAttributeInput {
	name: string;
	type: AdminAttributeType;
	displayName?: string;
	description?: string;
	allowedValues?: string[];
	minValue?: number;
	maxValue?: number;
	regexPattern?: string;
	required: boolean;
	multiValued: boolean;
}

/** Only the given members change. */
export interface AdminAttributePatch {
	displayName?: string | null;
	description?: string | null;
	allowedValues?: string[];
	minValue?: number | null;
	maxValue?: number | null;
	regexPattern?: string | null;
	required?: boolean;
	multiValued?: boolean;
}

export interface AdminAttributesClient {
	/** System attributes included, by name. */
	list(signal?: AbortSignal): Promise<AdminAttributeDefinition[]>;
	/** A name already used in the tenant answers 409. */
	create(input: AdminAttributeInput): Promise<AdminAttributeDefinition>;
	/** A system attribute answers 404. */
	update(id: string, patch: AdminAttributePatch): Promise<AdminAttributeDefinition>;
	/** Also removes the values administrators hold for it. A system attribute answers 404. */
	remove(id: string): Promise<void>;
}

type Row = Record<string, unknown>;

const record = (value: unknown): Row =>
	value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const textOrNull = (value: unknown): string | null =>
	typeof value === 'string' && value !== '' ? value : null;
/** PostgreSQL answers BIGINT columns as strings. */
const numberOrNull = (value: unknown): number | null => {
	const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
	return typeof number === 'number' && Number.isFinite(number) ? number : null;
};

export function adminAttributeFromRow(value: unknown): AdminAttributeDefinition {
	const row = record(value);
	return {
		id: text(row.id),
		name: text(row.name),
		displayName: textOrNull(row.display_name),
		description: textOrNull(row.description),
		type: text(row.attribute_type) || 'string',
		allowedValues: Array.isArray(row.allowed_values)
			? row.allowed_values.filter((item): item is string => typeof item === 'string')
			: [],
		minValue: numberOrNull(row.min_value),
		maxValue: numberOrNull(row.max_value),
		regexPattern: textOrNull(row.regex_pattern),
		required: row.is_required === true,
		multiValued: row.is_multi_valued === true,
		system: row.is_system === true
	};
}

/** The members of `source` that are set, under the API's field names. */
function wireFields(source: AdminAttributePatch | AdminAttributeInput): Row {
	const names = {
		displayName: 'display_name',
		description: 'description',
		allowedValues: 'allowed_values',
		minValue: 'min_value',
		maxValue: 'max_value',
		regexPattern: 'regex_pattern',
		required: 'is_required',
		multiValued: 'is_multi_valued'
	} as const;
	const body: Row = {};
	for (const [key, wire] of Object.entries(names)) {
		const value = source[key as keyof typeof names];
		if (value !== undefined) body[wire] = value;
	}
	return body;
}

async function readJson(response: Response): Promise<Row> {
	if (!response.ok) throw await errorFromResponse(response);
	return record(await response.json().catch(() => ({})));
}

export function httpAdminAttributes(tenantId?: string): AdminAttributesClient {
	const base = `${API_BASE_URL}/api/admin/admin-attributes`;
	const attributeUrl = (id: string) => `${base}/${encodeURIComponent(id)}`;
	const send = async (url: string, method: string, body?: Row) =>
		readJson(
			await adminFetch(url, {
				method,
				tenantId,
				...(body ? { includeJsonContentType: true, body: JSON.stringify(body) } : {})
			})
		);

	return {
		async list(signal) {
			const all: AdminAttributeDefinition[] = [];
			for (let page = 0; page < ATTRIBUTE_MAX_PAGES; page++) {
				signal?.throwIfAborted();
				const url = `${base}?include_system=true&limit=${ATTRIBUTE_PAGE_SIZE}&offset=${page * ATTRIBUTE_PAGE_SIZE}`;
				const body = await readJson(await adminFetch(url, { signal, tenantId }));
				const items = Array.isArray(body.items) ? body.items : [];
				all.push(...items.map(adminAttributeFromRow));
				if (items.length < ATTRIBUTE_PAGE_SIZE) break;
			}
			return all;
		},
		async create(input) {
			const body = await send(base, 'POST', {
				name: input.name,
				attribute_type: input.type,
				...wireFields(input)
			});
			return adminAttributeFromRow(body);
		},
		async update(id, patch) {
			return adminAttributeFromRow(await send(attributeUrl(id), 'PATCH', wireFields(patch)));
		},
		async remove(id) {
			await send(attributeUrl(id), 'DELETE');
		}
	};
}
