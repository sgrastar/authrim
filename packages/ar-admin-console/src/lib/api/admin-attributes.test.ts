import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, ConflictError } from './api-error';
import {
	ATTRIBUTE_PAGE_SIZE,
	adminAttributeFromRow,
	httpAdminAttributes
} from './admin-attributes';
import { fakeAdminAttributes } from './fake/admin-attributes-fake';

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const stub = (...answers: Response[]) => {
	const fetchMock = vi.fn(async () => answers.shift() ?? json({}));
	vi.stubGlobal('fetch', fetchMock);
	return () => fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
};

describe('admin attributes from the wire', () => {
	it('reads an attribute, with limits sent as strings', () => {
		expect(
			adminAttributeFromRow({
				id: 'a1',
				name: 'level',
				display_name: '',
				attribute_type: 'number',
				allowed_values: null,
				min_value: '1',
				max_value: 5,
				is_required: true,
				is_multi_valued: false,
				is_system: true
			})
		).toMatchObject({
			displayName: null,
			type: 'number',
			allowedValues: [],
			minValue: 1,
			maxValue: 5,
			required: true,
			multiValued: false,
			system: true
		});
	});
});

describe('the admin attributes client', () => {
	it('lists with system attributes, in the tenant given, until a short page', async () => {
		const full = Array.from({ length: ATTRIBUTE_PAGE_SIZE }, (_, i) => ({ id: `a${i}` }));
		const calls = stub(json({ items: full }), json({ items: [{ id: 'last' }] }));
		const list = await httpAdminAttributes('t1').list();
		expect(list).toHaveLength(ATTRIBUTE_PAGE_SIZE + 1);
		expect(calls()).toHaveLength(2);
		expect(calls()[0][0]).toContain(
			'/api/admin/admin-attributes?include_system=true&limit=500&offset=0'
		);
		expect(calls()[1][0]).toContain('offset=500');
		expect(new Headers(calls()[0][1].headers).get('X-Tenant-Id')).toBe('t1');
	});

	it('creates with the API field names and leaves out what is not set', async () => {
		const calls = stub(json({ id: 'a1', name: 'team' }, 201));
		await httpAdminAttributes('t1').create({
			name: 'team',
			type: 'enum',
			allowedValues: ['a', 'b'],
			required: true,
			multiValued: false
		});
		expect(calls()[0][1].method).toBe('POST');
		expect(JSON.parse(calls()[0][1].body as string)).toEqual({
			name: 'team',
			attribute_type: 'enum',
			allowed_values: ['a', 'b'],
			is_required: true,
			is_multi_valued: false
		});
	});

	it('patches only the given members, with null to clear', async () => {
		const calls = stub(json({ id: 'a 1' }));
		await httpAdminAttributes().update('a 1', { minValue: null, required: false });
		expect(calls()[0][0]).toMatch(/\/api\/admin\/admin-attributes\/a%201$/);
		expect(calls()[0][1].method).toBe('PATCH');
		expect(JSON.parse(calls()[0][1].body as string)).toEqual({
			min_value: null,
			is_required: false
		});
	});

	it('deletes by id', async () => {
		const calls = stub(json({ success: true }));
		await httpAdminAttributes().remove('a1');
		expect(calls()[0][0]).toMatch(/\/admin-attributes\/a1$/);
		expect(calls()[0][1].method).toBe('DELETE');
	});

	it('maps refusals to errors', async () => {
		stub(json({ error: 'conflict', message: 'Attribute already exists' }, 409));
		await expect(
			httpAdminAttributes().create({
				name: 'x',
				type: 'string',
				required: false,
				multiValued: false
			})
		).rejects.toBeInstanceOf(ConflictError);
		stub(json({ error: 'forbidden' }, 403));
		await expect(httpAdminAttributes().list()).rejects.toMatchObject({ status: 403 });
	});
});

describe('the fake admin attributes', () => {
	it('refuses a used name and changes to a system attribute', async () => {
		const client = fakeAdminAttributes();
		await expect(
			client.create({ name: 'department', type: 'string', required: false, multiValued: false })
		).rejects.toBeInstanceOf(ConflictError);
		await expect(client.remove('attr_system')).rejects.toBeInstanceOf(ApiError);
	});
});
