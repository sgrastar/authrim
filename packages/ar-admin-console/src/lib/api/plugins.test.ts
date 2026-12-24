import { afterEach, describe, expect, it, vi } from 'vitest';
import { approvalOf, httpPlugins } from './plugins';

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

const builtin = {
	id: 'notifier-resend',
	version: '1.0.0',
	capabilities: ['notifier.email'],
	official: true,
	meta: { name: 'Resend', description: 'Email', documentationUrl: 'javascript:alert(1)' },
	source: { type: 'builtin' },
	trustLevel: 'official'
};
const external = {
	id: 'badges',
	version: '2.0.0',
	capabilities: ['notifier.push'],
	backendKind: 'dynamic_worker',
	// What it says of itself does not make it built in.
	source: { type: 'builtin' },
	trustLevel: 'community',
	meta: { name: 'Badges' },
	credentialSlots: [{ configKey: 'printer', required: true }],
	resources: [{ logicalResourceId: 'r', binding: 'DB', kind: 'd1', access: 'read_write' }]
};
const status = { enabled: true, configured: true, missingRequiredFields: [] };
const detail = (config: unknown) => ({
	plugin: builtin,
	status: { ...status, hasTenantOverride: true },
	config,
	configSchema: { type: 'object', properties: { apiKey: { type: 'string' } }, required: ['apiKey'] }
});

describe('plugins client', () => {
	it('lists the plugins of the tenant', async () => {
		const calls = stub(() =>
			json({
				plugins: [
					{ ...builtin, ...status },
					{ ...external, ...status, enabled: false }
				]
			})
		);
		const list = await httpPlugins('acme').list();
		expect(new Headers(calls[0][1].headers).get('X-Tenant-Id')).toBe('acme');
		expect(list.map((row) => [row.id, row.kind, row.thirdParty, row.enabled])).toEqual([
			['notifier-resend', 'builtin', false, true],
			['badges', 'external', true, false]
		]);
	});

	it('refuses an answer without plugins', async () => {
		stub(() => json({}));
		await expect(httpPlugins('acme').list()).rejects.toThrow('plugins is missing');
	});

	it('keeps no part of a masked secret, by name or by look', async () => {
		stub(() =>
			json(detail({ apiKey: 'zqxw****vkjp', legacy: '****', defaultFrom: 'a@b.example' }))
		);
		const plugin = await httpPlugins('acme').get('notifier-resend');
		expect(plugin.config).toEqual({ defaultFrom: 'a@b.example' });
		expect(plugin.secretsSet).toEqual(['apiKey', 'legacy']);
		expect(JSON.stringify(plugin)).not.toMatch(/zqxw|vkjp|\*/);
		expect(plugin.documentationUrl).toBe('');
	});

	it('changes the revision with a secret, not with the order of keys', async () => {
		const revisionOf = async (config: unknown) => {
			stub(() => json(detail(config)));
			return (await httpPlugins('acme').get('notifier-resend')).revision;
		};
		const first = await revisionOf({ apiKey: 'zqxw****vkjp', fromName: 'A' });
		expect(await revisionOf({ fromName: 'A', apiKey: 'zqxw****vkjp' })).toBe(first);
		expect(await revisionOf({ apiKey: 'zqxw****bnmv', fromName: 'A' })).not.toBe(first);
	});

	it('reads which credentials of an external plugin are set from its configuration', async () => {
		const calls = stub((url) =>
			url.endsWith('/config')
				? json({ config: {}, configuredFields: ['printer'] })
				: json({ plugin: external, status, config: {} })
		);
		const plugin = await httpPlugins('acme').get('badges');
		expect(calls.map(([url]) => url.split('/api/')[1])).toEqual([
			'admin/plugins/badges',
			'admin/plugins/badges/config'
		]);
		expect(plugin.secretsSet).toEqual(['printer']);
		expect(plugin.resources).toEqual([
			{ id: 'r', binding: 'DB', kind: 'd1', access: 'read_write' }
		]);
	});

	it('writes nothing when the last check fails', async () => {
		const calls = stub(() => json({}));
		await expect(
			httpPlugins('acme').saveConfig('p', { apiKey: 'x' }, () => Promise.reject(new Error('stop')))
		).rejects.toThrow('stop');
		expect(calls).toHaveLength(0);
	});

	it('does not turn on an approval that changed after it was shown', async () => {
		let resources = external.resources;
		const calls = stub((url) =>
			url.endsWith('/config')
				? json({ config: {}, configuredFields: [] })
				: json({ plugin: { ...external, resources }, status, config: {} })
		);
		const client = httpPlugins('acme');
		const agreedTo = approvalOf(await client.get('badges'));
		resources = [{ ...external.resources[0], access: 'read_only' }];
		await expect(
			client.setEnabled('badges', true, async () => {
				if (approvalOf(await client.get('badges')) !== agreedTo) throw new Error('changed');
			})
		).rejects.toThrow('changed');
		expect(calls.filter(([url]) => url.endsWith('/enable'))).toHaveLength(0);
	});

	it('reads every part of an approval, in any order', () => {
		const approved = {
			version: '1',
			capabilities: ['a', 'b'],
			resources: [{ id: 'r', binding: 'DB', kind: 'd1', access: 'read_only' }],
			credentials: [{ key: 'k', required: false }]
		};
		const first = approvalOf(approved);
		expect(approvalOf({ ...approved, capabilities: ['b', 'a'] })).toBe(first);
		for (const changed of [
			{ version: '2' },
			{ capabilities: ['a'] },
			{ resources: [] },
			{ credentials: [{ key: 'k', required: true }] }
		])
			expect(approvalOf({ ...approved, ...changed })).not.toBe(first);
	});

	it('sends the changes in the body, and turns on and off', async () => {
		const calls = stub(() =>
			json({ enabled: false, provisioning: { kind: 'provisioning', state: 'pending' } }, 202)
		);
		const client = httpPlugins('acme');
		await client.saveConfig('p', { fromName: 'A' });
		expect(calls[0][1].method).toBe('PUT');
		expect(calls[0][1].body).toBe('{"config":{"fromName":"A"}}');
		expect(await client.setEnabled('p', true)).toEqual({
			enabled: false,
			provisioning: { kind: 'provisioning', state: 'pending' }
		});
		expect(calls[1][0]).toMatch(/\/plugins\/p\/enable$/);
	});
});
