import { afterEach, describe, expect, it, vi } from 'vitest';
import { adminPolicyFromRow, httpAdminPolicies, type AdminPolicyInput } from './admin-policies';
import { ApiError, ConflictError } from './api-error';

vi.mock('./api-surface', () => ({
	loadApiSurface: async () => ({ serves: () => true }),
	refreshApiSurface: async () => ({ serves: () => true }),
	recheckApiSurface: () => {}
}));

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function stub(body: unknown, status = 200) {
	const fetchMock = vi.fn(async () => json(body, status));
	vi.stubGlobal('fetch', fetchMock);
	return () => {
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		return { url, init, body: init.body ? JSON.parse(String(init.body)) : undefined };
	};
}

const input: AdminPolicyInput = {
	name: 'deny_delete',
	displayName: '',
	description: '',
	effect: 'deny',
	priority: 10,
	resourcePattern: 'admin:users:*',
	actions: ['delete'],
	conditions: { roles: ['viewer'] }
};

describe('an admin policy from the wire', () => {
	it('reads snake_case fields and a priority sent as text', () => {
		expect(
			adminPolicyFromRow({
				id: 'p1',
				name: 'n',
				display_name: '',
				description: 'd',
				effect: 'deny',
				priority: '5',
				resource_pattern: 'a:*',
				actions: ['read', 1],
				conditions: null,
				is_active: true,
				is_system: false
			})
		).toMatchObject({
			displayName: null,
			description: 'd',
			effect: 'deny',
			priority: 5,
			resourcePattern: 'a:*',
			actions: ['read'],
			conditions: {},
			active: true,
			system: false
		});
	});
});

describe('the admin policies client', () => {
	it('lists one page in the tenant given', async () => {
		const request = stub({ items: [{ id: 'p1' }], total: 41 });
		const list = await httpAdminPolicies('t1').list({ activeOnly: true, limit: 20, offset: 40 });
		expect(list.total).toBe(41);
		expect(list.items[0].id).toBe('p1');
		expect(request().url).toContain(
			'/api/admin/admin-policies?limit=20&offset=40&active_only=true'
		);
		expect(new Headers(request().init.headers).get('X-Tenant-Id')).toBe('t1');
	});

	it('creates with the API field names and leaves out empty texts', async () => {
		const request = stub({ id: 'p1' }, 201);
		await httpAdminPolicies('t1').create(input);
		expect(request().init.method).toBe('POST');
		expect(request().body).toEqual({
			name: 'deny_delete',
			effect: 'deny',
			priority: 10,
			resource_pattern: 'admin:users:*',
			actions: ['delete'],
			conditions: { roles: ['viewer'] }
		});
	});

	it('patches only what is given, an empty text included', async () => {
		const request = stub({ id: 'p1' });
		await httpAdminPolicies('t1').update('a/b', { description: '', priority: 0 });
		expect(request().url).toContain('/api/admin/admin-policies/a%2Fb');
		expect(request().init.method).toBe('PATCH');
		expect(request().body).toEqual({ description: '', priority: 0 });
	});

	it.each([
		[true, 'activate'],
		[false, 'deactivate']
	])('switches with its own route (%s)', async (active, route) => {
		const request = stub({ id: 'p1', is_active: active });
		const policy = await httpAdminPolicies('t1').setActive('p1', active);
		expect(policy.active).toBe(active);
		expect(request().url).toContain(`/api/admin/admin-policies/p1/${route}`);
		expect(request().init.method).toBe('POST');
	});

	it('deletes', async () => {
		const request = stub({ success: true });
		await httpAdminPolicies('t1').remove('p1');
		expect(request().init.method).toBe('DELETE');
	});

	it('maps a used name to a conflict and a missing policy to an ApiError', async () => {
		stub({ error: 'conflict', message: 'Policy with this name already exists' }, 409);
		await expect(httpAdminPolicies('t1').create(input)).rejects.toBeInstanceOf(ConflictError);
		stub({ error: 'not_found', message: 'Policy not found' }, 404);
		await expect(httpAdminPolicies('t1').get('x')).rejects.toSatisfy(
			(error) => error instanceof ApiError && error.notFound
		);
	});
});
