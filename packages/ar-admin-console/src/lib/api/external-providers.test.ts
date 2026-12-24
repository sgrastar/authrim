import { afterEach, describe, expect, it, vi } from 'vitest';
import { httpExternalProviders } from './external-providers';

vi.mock('#lib/auth/tenant-scope.svelte.js', () => ({ tenantScope: { tenantId: 'social-test' } }));
afterEach(() => vi.unstubAllGlobals());
const json = (body: unknown) => new Response(JSON.stringify(body));
const github = {
	id: 'gh',
	slug: 'github',
	providerType: 'oauth2',
	name: 'GitHub',
	enabled: true,
	hasSecret: true,
	updatedAt: 7,
	authorizationEndpoint: 'https://github.com/login/oauth/authorize',
	attributeMapping: { sub: 'id', broken: 4 },
	hasPrivateKey: true,
	providerQuirks: { teamId: 'T', privateKeyEncrypted: 'never-kept' }
};

describe('external providers client', () => {
	it('reads OAuth 2.0 providers like the others, without any secret', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(json({ providers: [github, { ...github, providerType: 'oidc' }] }))
		);
		const providers = await httpExternalProviders.list();
		expect(providers.map((p) => p.providerType)).toEqual(['oauth2', 'oidc']);
		expect(providers[0]).toMatchObject({
			slug: 'github',
			quirks: { teamId: 'T' },
			hasPrivateKey: true,
			attributeMapping: { sub: 'id' }
		});
		expect(providers[0].advanced?.authorizationEndpoint).toBe(github.authorizationEndpoint);
		expect(JSON.stringify(providers)).not.toContain('never-kept');
	});

	it('refuses a row that is not an upstream provider', async () => {
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ id: 'x', providerType: 'saml_idp' })));
		await expect(httpExternalProviders.get('x')).rejects.toThrow();
	});

	it('sends a change with the version it was made on, and nothing else', async () => {
		const fetcher = vi.fn().mockResolvedValue(json(github));
		vi.stubGlobal('fetch', fetcher);
		await httpExternalProviders.update('gh', { enabled: false, expected_updated_at: 7 });
		const [url, options] = fetcher.mock.calls[0];
		expect(String(url)).toContain('/api/admin/external-providers/gh');
		expect(options.method).toBe('PUT');
		expect(JSON.parse(options.body)).toEqual({ enabled: false, expected_updated_at: 7 });
	});

	it('deletes a provider', async () => {
		const fetcher = vi.fn().mockResolvedValue(json({ success: true }));
		vi.stubGlobal('fetch', fetcher);
		await httpExternalProviders.remove('a/b');
		expect(fetcher.mock.calls[0][0]).toBe('/api/admin/external-providers/a%2Fb');
		expect(fetcher.mock.calls[0][1].method).toBe('DELETE');
	});
});
