import { afterEach, describe, expect, it, vi } from 'vitest';
import { httpCheckResources } from './check-resources';

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function stub(answer: (url: string, init: RequestInit) => Response) {
	const calls: [string, RequestInit][] = [];
	vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => {
		calls.push([String(url), init]);
		return Promise.resolve(answer(String(url), init));
	});
	return calls;
}

const row = {
	id: 'rp_1',
	subject_type: 'group',
	subject_id: 'grp_1',
	resource_type: 'document',
	resource_id: 'doc_1',
	actions: ['read'],
	is_active: true,
	expires_at: 1_900_000_000,
	created_at: 1_800_000_000
};

describe('check resources client', () => {
	it('pages through types with the cursor the API gave', async () => {
		const calls = stub(() =>
			json({
				resource_types: [
					{
						resource_type: 'document',
						relations: { read: 'viewer' },
						created_at: 1.7e12,
						updated_at: 1.8e12,
						revision_token: 'tok:3'
					}
				],
				next_cursor: 'abc'
			})
		);
		const page = await httpCheckResources('t').listTypes({ cursor: 'xyz', limit: 5 });
		expect(calls[0][0]).toContain('/api/admin/check-resource-types?cursor=xyz&limit=5');
		expect(page).toEqual({
			items: [
				{
					resource_type: 'document',
					relations: { read: 'viewer' },
					created_at: 1.7e12,
					updated_at: 1.8e12,
					revision_token: 'tok:3'
				}
			],
			next: 'abc'
		});
	});

	it('sends the revision read with a save and a deletion, and null for create-only', async () => {
		const calls = stub(() => json({ resource_type: 'document', relations: {} }));
		const client = httpCheckResources('t');
		await client.putType('document', { read: 'viewer' }, undefined, 'tok:3');
		expect(JSON.parse(String(calls[0][1].body))).toEqual({
			relations: { read: 'viewer' },
			expected_revision_token: 'tok:3'
		});
		await client.putType('document', {}, undefined, null);
		expect(JSON.parse(String(calls[1][1].body))).toEqual({
			relations: {},
			expected_revision_token: null
		});
		await client.putType('document', {});
		expect(JSON.parse(String(calls[2][1].body))).toEqual({ relations: {} });
		await client.removeType('document', 'tok:3');
		expect(calls[3][0]).toContain('/check-resource-types/document?expected_revision_token=tok%3A3');
		await client.removeType('document');
		expect(calls[4][0]).not.toContain('expected_revision_token');
	});

	it('puts the whole map of a type', async () => {
		const calls = stub(() => json({ resource_type: 'document', relations: {}, updated_at: 1 }));
		await httpCheckResources('t').putType('document', { read: 'viewer' });
		expect(calls[0][0]).toMatch(/check-resource-types\/document$/);
		expect(calls[0][1].method).toBe('PUT');
		expect(JSON.parse(String(calls[0][1].body))).toEqual({ relations: { read: 'viewer' } });
	});

	it('runs the last check right before the write, and writes nothing when it throws', async () => {
		const calls = stub(() => json({ resource_type: 'document', relations: {}, updated_at: 1 }));
		const client = httpCheckResources('t');
		await client.putType('document', {}, async () => void expect(calls).toHaveLength(0));
		expect(calls).toHaveLength(1);
		const stop = () => Promise.reject(new Error('stop'));
		await expect(client.putType('document', {}, stop)).rejects.toThrow('stop');
		expect(calls).toHaveLength(1);
	});

	it('marks attributes the API could not read', async () => {
		stub(() =>
			json({
				resources: [
					{ resource_type: 'a', resource_id: 'b', attributes: null, attributes_invalid: true }
				],
				next_cursor: null
			})
		);
		const { items } = await httpCheckResources('t').listResources({ resource_id: 'b' });
		expect(items[0]).toMatchObject({ attributes: null, attributes_invalid: true, owner_id: null });
	});

	it('reads permission times in seconds, a condition, and pages by offset', async () => {
		const calls = stub(() =>
			json({ permissions: [row, { ...row, id: 'rp_2', condition: { a: 1 } }], total: 42 })
		);
		const result = await httpCheckResources('t').listPermissions({
			resource_type: 'document',
			page: 3,
			limit: 20
		});
		expect(calls[0][0]).toContain('resource_type=document&limit=20&offset=40');
		expect(result.total).toBe(42);
		expect(result.items.map((item) => item.conditional)).toEqual([false, true]);
		expect(result.items[0].expires_at).toBe(1_900_000_000_000);
	});

	it('tells an entitlement kept by provisioning from a permission', async () => {
		stub(() =>
			json({ permissions: [row, { ...row, subject_type: 'account', actions: [] }], total: 2 })
		);
		const { items } = await httpCheckResources('t').listPermissions();
		expect(items.map((item) => [item.subject_type, item.entitlement])).toEqual([
			['group', false],
			['account', true]
		]);
	});

	it('encodes a resource id in the path', async () => {
		const calls = stub(() => json({ permissions: [] }));
		await httpCheckResources('t').permissionsOn('document', 'a/b c');
		expect(calls[0][0]).toMatch(/resource\/document\/a%2Fb%20c$/);
	});

	it('sends an end in seconds, and none when there is none', async () => {
		const calls = stub(() => json(row, 201));
		const client = httpCheckResources('t');
		const input = {
			subject_type: 'user' as const,
			subject_id: 'u',
			resource_type: 'document',
			resource_id: 'doc_1',
			actions: ['*']
		};
		await client.createPermission({ ...input, expires_at: 2_000_500 });
		await client.createPermission({ ...input, expires_at: null });
		expect(JSON.parse(String(calls[0][1].body)).expires_at).toBe(2000);
		expect(JSON.parse(String(calls[1][1].body))).not.toHaveProperty('expires_at');
	});

	it('does not take a body without the list for an empty one', async () => {
		stub(() => json({}));
		await expect(httpCheckResources('t').listTypes()).rejects.toThrow();
	});
});
