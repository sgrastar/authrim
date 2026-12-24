/**
 * In-memory resource types, registered resources and per-resource permissions for Storybook and
 * tests. Follows what the Admin API refuses: an unknown type or permission 404, a second
 * permission for the same subject and resource 409.
 */
import { ApiError, ConflictError } from '../api-error';
import type {
	CheckResourcesClient,
	RegisteredResource,
	ResourcePermission,
	ResourceType
} from '../check-resources';

const NOW = Date.UTC(2026, 10, 27, 3, 0, 0);
const DAY = 86_400_000;

export interface FakeCheckResourcesOptions {
	types?: ResourceType[];
	resources?: RegisteredResource[];
	permissions?: ResourcePermission[];
	delay?: number;
	/** Fail a call with a status. */
	failOn?: Partial<Record<keyof CheckResourcesClient, 403 | 404 | 409 | 500>>;
	/** Someone else saves the type between the page's first read and its next one. */
	changedMeanwhile?: boolean;
	/** Someone else saves this type while a write is being confirmed, before its last check. */
	savedBeforeWrite?: ResourceType;
	/** Someone else saves this type between a write's last check and the write itself. */
	savedDuringWrite?: ResourceType;
}

export const sampleResourceTypes = (): ResourceType[] => [
	{
		resource_type: 'document',
		relations: { read: 'viewer', write: 'editor', delete: 'owner' },
		created_at: NOW - 30 * DAY,
		updated_at: NOW - 3 * DAY
	},
	{
		resource_type: 'folder',
		relations: { read: 'viewer' },
		created_at: NOW - 30 * DAY,
		updated_at: NOW - 9 * DAY
	},
	{
		resource_type: 'invoice',
		relations: {},
		created_at: NOW - 30 * DAY,
		updated_at: NOW - 20 * DAY
	}
];

const resource = (
	resource_type: string,
	resource_id: string,
	extra: Partial<RegisteredResource> = {}
): RegisteredResource => ({
	resource_type,
	resource_id,
	owner_id: null,
	group_id: null,
	attributes: null,
	attributes_invalid: false,
	updated_at: NOW - DAY,
	...extra
});

export const sampleResources = (): RegisteredResource[] => [
	resource('document', 'doc_1', {
		owner_id: 'usr_aiko',
		group_id: 'grp_eng',
		attributes: { classification: 'internal', region: 'jp' }
	}),
	resource('document', 'doc_2', { owner_id: 'usr_ben' }),
	resource('document', 'doc_3', { attributes_invalid: true }),
	resource('report', 'q3', { group_id: 'grp_eng' })
];

const permission = (
	id: string,
	subject: [ResourcePermission['subject_type'], string],
	target: [string, string],
	actions: string[],
	extra: Partial<ResourcePermission> = {}
): ResourcePermission => ({
	id,
	subject_type: subject[0],
	subject_id: subject[1],
	resource_type: target[0],
	resource_id: target[1],
	actions,
	conditional: false,
	entitlement: false,
	active: true,
	expires_at: null,
	created_at: NOW - 5 * DAY,
	...extra
});

export const samplePermissions = (): ResourcePermission[] => [
	permission('rp_1', ['user', 'usr_chen'], ['document', 'doc_1'], ['read']),
	permission('rp_2', ['group', 'grp_eng'], ['document', 'doc_1'], ['read', 'write']),
	permission('rp_3', ['role', 'role_editor'], ['document', 'doc_2'], ['*'], {
		expires_at: Date.UTC(2020, 0, 1)
	}),
	permission('rp_4', ['user', 'usr_ben'], ['invoice', 'inv_7'], ['approve'], { conditional: true }),
	permission('rp_5', ['account', 'acc_9'], ['entitlement', 'vpn'], [], { entitlement: true })
];

export function createFakeCheckResources(
	options: FakeCheckResourcesOptions = {}
): CheckResourcesClient {
	let types = structuredClone(options.types ?? sampleResourceTypes());
	const resources = structuredClone(options.resources ?? sampleResources());
	let permissions = structuredClone(options.permissions ?? samplePermissions());
	let reads = 0;
	let made = 0;

	const find = (resourceType: string) =>
		types.find((entry) => entry.resource_type === resourceType);
	function store(entry: ResourceType) {
		types = [...types.filter((other) => other.resource_type !== entry.resource_type), entry].sort(
			(a, b) => a.resource_type.localeCompare(b.resource_type)
		);
		return entry;
	}

	async function call<T>(name: keyof CheckResourcesClient, run: () => T): Promise<T> {
		if (options.delay) await new Promise((done) => setTimeout(done, options.delay));
		const status = options.failOn?.[name];
		if (status === 409)
			throw new ConflictError('The resource type changed since it was read. Try again.', {
				error: 'check_resource_type_conflict'
			});
		if (status) throw new ApiError(status, '', `Fake failure ${status}`);
		return structuredClone(run());
	}
	const missing = () => new ApiError(404, 'not_found', 'Not found');
	/** A cursor is the index the next page starts at. */
	function cut<T>(rows: T[], cursor = '0', limit = 50) {
		const from = Number(cursor);
		return {
			items: rows.slice(from, from + limit),
			next: from + limit < rows.length ? String(from + limit) : null
		};
	}

	return {
		listTypes: ({ cursor, limit } = {}) => call('listTypes', () => cut(types, cursor, limit)),
		getType: (resourceType) =>
			call('getType', () => {
				const found = find(resourceType);
				if (!found) throw missing();
				if (options.changedMeanwhile && ++reads === 2) {
					found.relations = { read: 'viewer' };
					found.updated_at = NOW;
				}
				return found;
			}),
		putType: async (resourceType, relations, lastCheck) => {
			if (options.savedBeforeWrite) store(structuredClone(options.savedBeforeWrite));
			await lastCheck?.();
			if (options.savedDuringWrite) store(structuredClone(options.savedDuringWrite));
			return call('putType', () =>
				store({
					resource_type: resourceType,
					relations: { ...relations },
					created_at: find(resourceType)?.created_at ?? NOW,
					updated_at: NOW
				})
			);
		},
		removeType: (resourceType) =>
			call('removeType', () => {
				if (!types.some((entry) => entry.resource_type === resourceType)) throw missing();
				types = types.filter((entry) => entry.resource_type !== resourceType);
			}),
		listResources: ({ resource_type, resource_id, cursor, limit } = {}) =>
			call('listResources', () =>
				cut(
					resources.filter(
						(entry) =>
							(!resource_type || entry.resource_type === resource_type) &&
							(!resource_id || entry.resource_id === resource_id)
					),
					cursor,
					limit
				)
			),
		listPermissions: ({ resource_type, subject_type, page = 1, limit = 20 } = {}) =>
			call('listPermissions', () => {
				const rows = permissions.filter(
					(entry) =>
						(!resource_type || entry.resource_type === resource_type) &&
						(!subject_type || entry.subject_type === subject_type)
				);
				return { items: rows.slice((page - 1) * limit, page * limit), total: rows.length };
			}),
		permissionsOn: (resourceType, resourceId) =>
			call('permissionsOn', () =>
				permissions.filter(
					(entry) =>
						entry.active && entry.resource_type === resourceType && entry.resource_id === resourceId
				)
			),
		createPermission: (input) =>
			call('createPermission', () => {
				const same = (entry: ResourcePermission) =>
					entry.subject_type === input.subject_type &&
					entry.subject_id === input.subject_id &&
					entry.resource_type === input.resource_type &&
					entry.resource_id === input.resource_id;
				if (permissions.some(same))
					throw new ConflictError('Permission already exists for this subject and resource.', {
						error: 'conflict'
					});
				permissions = [
					{
						...input,
						id: `rp_new${++made}`,
						conditional: false,
						entitlement: false,
						active: true,
						created_at: NOW
					},
					...permissions
				];
			}),
		removePermission: (permissionId) =>
			call('removePermission', () => {
				if (!permissions.some((entry) => entry.id === permissionId)) throw missing();
				permissions = permissions.filter((entry) => entry.id !== permissionId);
			})
	};
}
