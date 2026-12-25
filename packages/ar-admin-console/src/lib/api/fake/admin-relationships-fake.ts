/**
 * In-memory admin relationships for Storybook and tests. Follows the Admin API's rules that the
 * page reacts to: a type name is used once and a relationship still running is made once (409),
 * an administrator it does not know is refused (404), a system type cannot be changed or deleted
 * (403), deleting a type keeps its relationships, and ended relationships are not listed.
 */
import { ApiError, ConflictError } from '../api-error';
import {
	ADMIN_USER_TYPE,
	type AdminRelationship,
	type AdminRelationshipsClient,
	type AdminRelationshipType
} from '../admin-relationships';

export type FakeRelationshipsCall = keyof AdminRelationshipsClient;

export interface FakeAdminRelationshipsOptions {
	types?: AdminRelationshipType[];
	relationships?: AdminRelationship[];
	/** The administrators that exist; a relationship naming another one answers 404. */
	adminIds?: string[];
	delay?: number;
	failOn?: Partial<Record<FakeRelationshipsCall, 403 | 404 | 500>>;
}

const DAY = 86_400_000;

export function sampleRelationshipTypes(): AdminRelationshipType[] {
	return [
		{
			id: 'def_supervises',
			relation_name: 'admin_supervises',
			display_name: 'Supervises',
			description: 'An administrator who oversees another one.',
			priority: 100,
			is_system: true
		},
		{
			id: 'def_member',
			relation_name: 'admin_team_member',
			display_name: 'Team member',
			description: null,
			priority: 10,
			is_system: false
		}
	];
}

export function sampleRelationships(): AdminRelationship[] {
	const base = {
		from_type: ADMIN_USER_TYPE,
		to_type: ADMIN_USER_TYPE,
		permission_level: 'full' as const,
		is_transitive: false,
		is_bidirectional: false,
		expires_at: null
	};
	return [
		{
			...base,
			id: 'rel_1',
			relationship_type: 'admin_supervises',
			from_id: 'adm_1',
			to_id: 'adm_2',
			is_transitive: true
		},
		{
			...base,
			id: 'rel_2',
			relationship_type: 'admin_team_member',
			from_id: 'adm_3',
			to_type: 'tenant',
			to_id: 'acme',
			permission_level: 'read_only',
			is_bidirectional: true,
			expires_at: Date.now() + 30 * DAY
		}
	];
}

const failure = (status: 403 | 404 | 500) =>
	new ApiError(status, status === 404 ? 'not_found' : 'error', `Failed (${status})`);

export function fakeAdminRelationships(
	options: FakeAdminRelationshipsOptions = {}
): AdminRelationshipsClient {
	const types = structuredClone(options.types ?? sampleRelationshipTypes());
	let relationships = structuredClone(options.relationships ?? sampleRelationships());
	const adminIds = new Set(options.adminIds ?? ['adm_1', 'adm_2', 'adm_3', 'adm_4', 'adm_5']);
	let next = 100;

	async function call<T>(name: FakeRelationshipsCall, run: () => T): Promise<T> {
		if (options.delay) await new Promise((resolve) => setTimeout(resolve, options.delay));
		const status = options.failOn?.[name];
		if (status !== undefined) throw failure(status);
		return run();
	}
	const editable = (typeId: string) => {
		const type = types.find((item) => item.id === typeId);
		if (!type) throw failure(404);
		if (type.is_system) throw failure(403);
		return type;
	};
	const running = (item: AdminRelationship) =>
		item.expires_at === null || item.expires_at > Date.now();

	return {
		listTypes: () =>
			call('listTypes', () => structuredClone([...types].sort((a, b) => b.priority - a.priority))),
		createType: (input) =>
			call('createType', () => {
				const name = input.relation_name.trim();
				if (types.some((item) => item.relation_name === name)) {
					throw new ConflictError('Name in use', {});
				}
				types.push({
					id: `def_${next++}`,
					relation_name: name,
					display_name: input.display_name?.trim() || null,
					description: input.description?.trim() || null,
					priority: input.priority ?? 0,
					is_system: false
				});
			}),
		updateType: (typeId, patch) =>
			call('updateType', () => {
				const type = editable(typeId);
				if (patch.display_name !== undefined) type.display_name = patch.display_name || null;
				if (patch.description !== undefined) type.description = patch.description || null;
				if (patch.priority !== undefined) type.priority = patch.priority;
			}),
		deleteType: (typeId) =>
			call('deleteType', () => {
				types.splice(types.indexOf(editable(typeId)), 1);
			}),
		list: (query) =>
			call('list', () => {
				const found = relationships.filter(
					(item) => running(item) && (!query.type || item.relationship_type === query.type)
				);
				return {
					items: structuredClone(found.slice(query.offset, query.offset + query.limit)),
					total: found.length
				};
			}),
		create: (input) =>
			call('create', () => {
				for (const [type, id] of [
					[input.from_type, input.from_id],
					[input.to_type, input.to_id]
				]) {
					if (type === ADMIN_USER_TYPE && !adminIds.has(id)) throw failure(404);
				}
				const same = relationships.some(
					(item) =>
						running(item) &&
						item.relationship_type === input.relationship_type &&
						item.from_type === input.from_type &&
						item.from_id === input.from_id &&
						item.to_type === input.to_type &&
						item.to_id === input.to_id
				);
				if (same) throw new ConflictError('Relationship already exists', {});
				relationships.unshift({
					...input,
					id: `rel_${next++}`,
					expires_at: input.expires_at ?? null
				});
			}),
		remove: (relationshipId) =>
			call('remove', () => {
				if (!relationships.some((item) => item.id === relationshipId)) throw failure(404);
				relationships = relationships.filter((item) => item.id !== relationshipId);
			})
	};
}
