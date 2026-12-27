import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, ConflictError } from './api-error';
import { databaseConnectionFromRow, httpDatabaseConnections } from './database-connections';
import { fakeDatabaseConnections } from './fake/database-connections-fake';

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Answers each request in turn, and the served-routes read with "everything". */
function stub(...responses: Response[]) {
	const calls: Array<{ url: string; method: string; body: unknown }> = [];
	const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
		if (url.includes('/me/api-surface')) return json({ error: 'unavailable' }, 404);
		calls.push({
			url,
			method: init.method ?? 'GET',
			body: init.body ? JSON.parse(init.body as string) : undefined
		});
		return responses.shift() ?? json({});
	});
	vi.stubGlobal('fetch', fetchMock);
	return calls;
}

const client = httpDatabaseConnections();

describe('connections from the wire', () => {
	it('reads a setup connection and its assignments', () => {
		const connection = databaseConnectionFromRow({
			id: 'setup-d1-admin',
			name: 'setup-d1-admin',
			provider: 'd1',
			read_only: true,
			config: { bindingRef: 'DB_ADMIN' },
			tenant_assignments: [{ id: 'platform', name: 'Platform', kind: 'platform' }]
		});
		expect(connection).toMatchObject({
			displayName: 'setup-d1-admin',
			readOnly: true,
			hasCredential: false,
			status: 'active',
			assignments: [{ kind: 'platform' }]
		});
	});
});

describe('the database connections client', () => {
	it('lists the items', async () => {
		const calls = stub(json({ items: [{ id: 'a', name: 'a' }], total: 1 }));
		expect(await client.list()).toHaveLength(1);
		expect(calls[0]).toMatchObject({ method: 'GET' });
		expect(calls[0].url).toMatch(/\/api\/admin\/database-connections$/);
	});

	it('creates with the API field names, leaving out what is empty', async () => {
		const calls = stub(json({ id: 'a', name: 'a' }, 201));
		await client.create({
			name: ' a ',
			displayName: '',
			provider: 'postgres',
			config: {},
			credential: { connectionString: 'postgres://example.invalid/x' },
			status: 'active'
		});
		expect(calls[0].body).toEqual({
			name: 'a',
			provider: 'postgres',
			config: {},
			credential: { connectionString: 'postgres://example.invalid/x' },
			status: 'active'
		});
	});

	it('patches, replaces the credential and deletes at the connection', async () => {
		const calls = stub(json({}), json({}), json({ success: true }));
		await client.update('a b', { description: '', status: 'disabled' });
		await client.replaceCredential('a b', { connectionString: 'dummy' });
		await client.remove('a b');
		expect(calls.map((call) => [call.method, call.url.split('/database-connections/')[1]])).toEqual(
			[
				['PATCH', 'a%20b'],
				['PUT', 'a%20b/credentials'],
				['DELETE', 'a%20b']
			]
		);
		expect(calls[0].body).toEqual({ description: null, status: 'disabled' });
		expect(calls[1].body).toEqual({ credential: { connectionString: 'dummy' } });
	});

	it('returns a failed test as a result, and refusals as errors', async () => {
		stub(
			json({ status: 'error', provider: 'd1', message: 'no binding', latency_ms: 3 }, 400),
			json({ error: 'invalid_request' }, 400)
		);
		expect(await client.test('a')).toEqual({
			status: 'error',
			message: 'no binding',
			latencyMs: 3
		});
		await expect(client.test('a')).rejects.toBeInstanceOf(ApiError);
	});

	it('maps the approval refusal and the in-use conflict', async () => {
		stub(json({ error: 'approval_required' }, 403), json({ error: 'invalid_request' }, 409));
		await expect(client.remove('a')).rejects.toMatchObject({
			status: 403,
			code: 'approval_required'
		});
		await expect(client.remove('a')).rejects.toBeInstanceOf(ConflictError);
	});

	it('reads the registered uses', async () => {
		const calls = stub(
			json({ items: [{ id: 'u', purpose: 'p', resource_type: 't', resource_id: 'r' }] })
		);
		expect(await client.usage('a')).toEqual([
			{ id: 'u', purpose: 'p', resourceType: 't', resourceId: 'r', tenantId: null }
		]);
		expect(calls[0].url).toMatch(/\/a\/usage$/);
	});
});

describe('the fake', () => {
	it('refuses to delete a connection in use, and changes to setup ones', async () => {
		const fake = fakeDatabaseConnections();
		await expect(fake.remove('conn_reports')).rejects.toBeInstanceOf(ConflictError);
		await expect(fake.update('setup-d1-core', {})).rejects.toMatchObject({ status: 404 });
	});
});
