import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './api-error';
import { emailSettingsFromBody, httpEmailSettings } from './email-settings';
import { MalformedResponseError } from './end-user-groups';
import { createFakeEmailSettings } from './fake/email-settings-fake';

afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const body = {
	tenantId: 't1',
	settings: { strategy: 'priority_failover', providerOrder: ['b', 7, 'a'] },
	providers: [{ id: 'a', name: 'A', configSource: 'env', defaultFrom: 'a@example.com' }]
};

/** The call to the settings route (the console may also read which routes are served). */
function settingsCall(fetchMock: ReturnType<typeof vi.fn>): [string, RequestInit] {
	const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
	const call = calls.find(([url]) => url.includes('/email-settings'));
	if (!call) throw new Error('the settings route was not called');
	return call;
}

describe('email settings from the wire', () => {
	it('reads the order and the providers', () => {
		expect(emailSettingsFromBody(body)).toEqual({
			order: ['b', 'a'],
			providers: [
				{
					id: 'a',
					name: 'A',
					description: '',
					configSource: 'env',
					defaultFrom: 'a@example.com'
				}
			]
		});
	});

	it('refuses a body without providers or order', () => {
		expect(() => emailSettingsFromBody({ settings: { providerOrder: [] } })).toThrow(
			MalformedResponseError
		);
		expect(() => emailSettingsFromBody({ providers: [] })).toThrow(MalformedResponseError);
	});
});

describe('the email settings client', () => {
	it('reads the tenant’s settings, the tenant in the path and the header', async () => {
		const fetchMock = vi.fn(async () => json(body));
		vi.stubGlobal('fetch', fetchMock);
		await httpEmailSettings('t 1').get();
		const [url, init] = settingsCall(fetchMock);
		expect(url).toContain('/api/admin/tenants/t%201/email-settings');
		expect(new Headers(init.headers).get('X-Tenant-Id')).toBe('t 1');
	});

	it('saves the strategy and the order with PATCH', async () => {
		const fetchMock = vi.fn(async () => json(body));
		vi.stubGlobal('fetch', fetchMock);
		await httpEmailSettings('t1').save(['b', 'a']);
		const [, init] = settingsCall(fetchMock);
		expect(init.method).toBe('PATCH');
		expect(JSON.parse(init.body as string)).toEqual({
			strategy: 'priority_failover',
			providerOrder: ['b', 'a']
		});
	});

	it('keeps the API’s code of a refusal', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => json({ error: 'invalid_provider', error_description: 'x' }, 400))
		);
		const failure = await httpEmailSettings('t1')
			.save(['z'])
			.catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(ApiError);
		expect(failure).toMatchObject({ status: 400, code: 'invalid_provider' });
	});
});

describe('the fake', () => {
	it('refuses a provider that cannot be chosen, and keeps what was saved', async () => {
		const client = createFakeEmailSettings();
		await expect(client.save(['nope'])).rejects.toMatchObject({ code: 'invalid_provider' });
		const [first] = (await client.get()).providers;
		await client.save([first.id]);
		expect((await client.get()).order).toEqual([first.id]);
	});
});
