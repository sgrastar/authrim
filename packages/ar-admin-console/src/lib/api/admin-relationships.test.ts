import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, ConflictError } from './api-error';
import {
	httpAdminRelationships,
	relationshipFromRow,
	relationshipTypeFromRow
} from './admin-relationships';

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Answers the served-routes list with everything, and every other request with `answer`. */
function stubFetch(answer: () => Response) {
	const calls: { url: string; init: RequestInit }[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string, init: RequestInit = {}) => {
			if (url.includes('/me/api-surface')) return json({}, 404);
			calls.push({ url, init });
			return answer();
		})
	);
	return calls;
}

describe('rows from the wire', () => {
	it('reads a relationship, with times that come as text', () => {
		expect(
			relationshipFromRow({
				id: 'r1',
				relationship_type: 't',
				from_type: 'admin_user',
				from_id: 'a',
				to_type: 'tenant',
				to_id: 'b',
				permission_level: 'other',
				is_transitive: 1,
				is_bidirectional: false,
				expires_at: '1800000000000'
			})
		).toMatchObject({
			permission_level: null,
			is_transitive: true,
			is_bidirectional: false,
			expires_at: 1800000000000
		});
		expect(relationshipFromRow({ expires_at: null }).expires_at).toBeNull();
	});

	it('reads a type, with empty texts as none', () => {
		expect(
			relationshipTypeFromRow({
				id: 'd',
				relation_name: 'n',
				display_name: '',
				description: null,
				priority: '5',
				is_system: true
			})
		).toEqual({
			id: 'd',
			relation_name: 'n',
			display_name: null,
			description: null,
			priority: 5,
			is_system: true
		});
	});
});

describe('the admin relationships client', () => {
	it('pages and filters the relationships in the tenant given', async () => {
		const calls = stubFetch(() => json({ items: [{ id: 'r1' }], total: '21' }));
		const list = await httpAdminRelationships('t1').list({ type: 'a b', limit: 20, offset: 40 });
		expect(list.total).toBe(21);
		expect(list.items[0].id).toBe('r1');
		expect(calls[0].url).toContain('/api/admin/admin-relationships?limit=20&offset=40&type=a+b');
		expect(new Headers(calls[0].init.headers).get('X-Tenant-Id')).toBe('t1');
	});

	it('creates with the backend field names and no empty end', async () => {
		const calls = stubFetch(() => json({}, 201));
		await httpAdminRelationships('t1').create({
			relationship_type: 'admin_supervises',
			from_type: 'admin_user',
			from_id: ' a ',
			to_type: ' ',
			to_id: 'b',
			permission_level: 'limited',
			is_transitive: false,
			is_bidirectional: true
		});
		expect(calls[0].init.method).toBe('POST');
		expect(JSON.parse(calls[0].init.body as string)).toEqual({
			relationship_type: 'admin_supervises',
			from_type: 'admin_user',
			from_id: 'a',
			to_type: 'admin_user',
			to_id: 'b',
			permission_level: 'limited',
			is_transitive: false,
			is_bidirectional: true
		});
	});

	it('creates a type with what was given, and patches without the name', async () => {
		const calls = stubFetch(() => json({}));
		const client = httpAdminRelationships('t1');
		await client.createType({ relation_name: ' n ', display_name: '', priority: 0 });
		await client.updateType('d/1', { display_name: '', priority: 3 });
		expect(JSON.parse(calls[0].init.body as string)).toEqual({ relation_name: 'n', priority: 0 });
		expect(calls[1].url).toContain('/api/admin/admin-rebac-definitions/d%2F1');
		expect(calls[1].init.method).toBe('PATCH');
		expect(JSON.parse(calls[1].init.body as string)).toEqual({ display_name: '', priority: 3 });
	});

	it('deletes by ID', async () => {
		const calls = stubFetch(() => json({ success: true }));
		const client = httpAdminRelationships('t1');
		await client.remove('r1');
		await client.deleteType('d1');
		expect(calls.map((call) => [call.init.method, call.url.split('/api/admin/')[1]])).toEqual([
			['DELETE', 'admin-relationships/r1'],
			['DELETE', 'admin-rebac-definitions/d1']
		]);
	});

	it('maps refusals', async () => {
		stubFetch(() => json({ error: 'conflict', message: 'Relationship already exists' }, 409));
		const client = httpAdminRelationships('t1');
		await expect(client.remove('r1')).rejects.toBeInstanceOf(ConflictError);
		stubFetch(() => json({ error: 'forbidden' }, 403));
		const refused = await client.listTypes().catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(ApiError);
		expect((refused as ApiError).status).toBe(403);
	});
});
