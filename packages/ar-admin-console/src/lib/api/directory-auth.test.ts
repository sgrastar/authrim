import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './api-error';
import {
	DirectoryConfigChangedError,
	directoryConfigFromBody,
	httpDirectoryAuth
} from './directory-auth';
import { MalformedResponseError } from './end-user-groups';
import { sampleConnector, sampleDirectoryConfig } from './fake/directory-auth-fake';

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const BASE = '/api/admin/tenants/t%201/directory-connectors';

/** Answers the directory routes in turn; returns the calls made to them. */
function stub(...answers: Response[]) {
	const calls: Array<{ url: string; method: string; body: unknown; headers: Headers }> = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: string, init: RequestInit = {}) => {
			if (!input.includes('/directory-connectors')) return json({}, 500);
			calls.push({
				url: input,
				method: init.method ?? 'GET',
				body: init.body ? JSON.parse(init.body as string) : undefined,
				headers: new Headers(init.headers)
			});
			const answer = answers.shift();
			if (!answer) throw new Error(`unexpected request ${input}`);
			return answer;
		})
	);
	return calls;
}

const document = () => ({ tenantId: 't 1', ...sampleDirectoryConfig() });
const client = () => httpDirectoryAuth('t 1');

describe('the settings document', () => {
	it('is read for the tenant and keeps members it does not know', async () => {
		const extra = { ...sampleConnector('campus'), future: 1 };
		const calls = stub(json({ ...document(), connectors: [extra] }));
		const config = await client().get();
		expect(config.connectors[0]).toEqual(extra);
		expect(calls[0].url).toContain(BASE);
		expect(calls[0].headers.get('X-Tenant-Id')).toBe('t 1');
	});

	it('refuses a body it could not write back safely', () => {
		expect(() => directoryConfigFromBody(null)).toThrow(MalformedResponseError);
		expect(() => directoryConfigFromBody({ ...document(), connectors: undefined })).toThrow(
			MalformedResponseError
		);
		expect(() =>
			directoryConfigFromBody({
				...document(),
				connectors: [{ ...sampleConnector('a'), relay: null }]
			})
		).toThrow(MalformedResponseError);
	});

	it('is read again, then replaced whole', async () => {
		const next = { ...sampleDirectoryConfig(), auto_provision: false };
		const calls = stub(json(document()), json({ tenantId: 't 1', ...next }));
		expect(await client().save(sampleDirectoryConfig(), next)).toEqual(next);
		expect(calls.map((call) => call.method)).toEqual(['GET', 'PUT']);
		expect(calls[1].body).toEqual(next);
	});

	it('is not written when it changed since it was read', async () => {
		const other = document();
		other.connectors.push(sampleConnector('new', { connector_id: 'wwcon_SampleSample0003' }));
		const calls = stub(json(other));
		await expect(
			client().save(sampleDirectoryConfig(), sampleDirectoryConfig())
		).rejects.toBeInstanceOf(DirectoryConfigChangedError);
		expect(calls).toHaveLength(1);
	});

	it('keeps the API’s reason of a refusal', async () => {
		stub(
			json(document()),
			json({ error: 'invalid_directory_connector_config', error_description: 'why' }, 400)
		);
		await expect(
			client().save(sampleDirectoryConfig(), sampleDirectoryConfig())
		).rejects.toMatchObject({
			status: 400,
			code: 'invalid_directory_connector_config',
			message: 'why'
		});
	});
});

describe('secrets', () => {
	const answer = { connector_id: 'a', key_id: 'k', secret_ref: 'managed:a', secret: 'dummy' };

	it('issues and rotates', async () => {
		const calls = stub(
			json(answer),
			json({ ...answer, previous_retire_after: '2026-12-25T00:00:00.000Z' })
		);
		expect(await client().issueSecret('a')).toEqual({
			keyId: 'k',
			secretRef: 'managed:a',
			secret: 'dummy',
			previousRetireAfter: null
		});
		expect((await client().rotateSecret('a')).previousRetireAfter).toBe('2026-12-25T00:00:00.000Z');
		expect(calls.map((call) => `${call.method} ${call.url.split(BASE)[1]}`)).toEqual([
			'POST /a/secret',
			'POST /a/secret/rotate'
		]);
	});
});

describe('the connection check', () => {
	it('reads the relay’s connections', async () => {
		stub(
			json({ ok: true, connector_id: 'a', status: 200, body: { authenticated_connections: 0 } })
		);
		expect(await client().checkHealth('a')).toEqual({ ok: true, status: 200, connections: 0 });
	});

	it('takes an unreachable connector as a result, not a failure', async () => {
		stub(json({ ok: false, connector_id: 'a', error: 'health_check_failed' }, 502));
		expect(await client().checkHealth('a')).toEqual({
			ok: false,
			status: null,
			connections: null
		});
	});

	it('fails when the check itself was refused', async () => {
		stub(json({ error: 'capability_disabled' }, 403));
		const failure = await client()
			.checkHealth('a')
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(ApiError);
		expect((failure as ApiError).capabilityDisabled).toBe(true);
	});
});

describe('pending users', () => {
	it('lists those waiting', async () => {
		const calls = stub(
			json({
				items: [
					{
						id: 'p1',
						connector_id: 'wwcon_SampleSample0001',
						directory_subject: 's',
						login_identifier: 'a@example.com',
						directory_facts: { groups: ['x'] },
						created_at: 1,
						updated_at: 2
					}
				]
			})
		);
		expect(await client().pendingUsers()).toEqual([
			{
				id: 'p1',
				connectorId: 'wwcon_SampleSample0001',
				directorySubject: 's',
				loginIdentifier: 'a@example.com',
				createdAt: 1,
				updatedAt: 2
			}
		]);
		expect(calls[0].url).toContain(`${BASE}/pending-users?status=pending&limit=100`);
	});

	it('links and rejects', async () => {
		const calls = stub(json({ ok: true }), json({ ok: true }), json({ ok: true }));
		await client().linkPending('p/1', ' user-1 ');
		await client().rejectPending('p1', ' left ');
		await client().rejectPending('p1', ' ');
		expect(calls[0].url).toContain(`${BASE}/pending-users/p%2F1`);
		expect(calls.map((call) => call.body)).toEqual([
			{ action: 'link', user_id: 'user-1' },
			{ action: 'reject', reason: 'left' },
			{ action: 'reject' }
		]);
	});
});
