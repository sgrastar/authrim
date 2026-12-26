import { describe, expect, it, vi } from 'vitest';
import { actions, load } from '../routes/(main)/discover/+page.server';

function createCookies(initial: Record<string, string> = {}) {
	const store = new Map<string, string>(Object.entries(initial));
	return {
		get: vi.fn((key: string) => store.get(key)),
		set: vi.fn((key: string, value: string) => {
			store.set(key, value);
		}),
		delete: vi.fn((key: string) => {
			store.delete(key);
		})
	};
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' }
	});
}

describe('discover resolution', () => {
	it('redirects common-entry discovery success to the resolved tenant login URL', async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(
				jsonResponse({
					config: {
						tenant_id: 'default',
						mode: 'discovery_optional',
						discovery_methods: ['email_exact', 'tenant_code', 'tenant_slug'],
						selection_policy: 'select_if_multiple',
						allow_manual_tenant_entry: true,
						remember_last_tenant: true,
						redirect_default_login_to_discovery: true,
						require_common_discovery_before_login: true,
						redirect_tenant_discover_to_common_entry: true
					},
					single_tenant_mode: false,
					is_common_entry_host: true,
					common_discover_url: 'https://multi-tenant.authrim.com/discover'
				})
			)
			.mockResolvedValueOnce(
				jsonResponse({
					result: 'resolved',
					candidate: {
						tenant_id: 'first',
						tenant_code: 'first',
						display_name: 'First Tenant',
						login_url: 'https://first.multi-tenant.authrim.com/login',
						source: 'tenant_code'
					}
				})
			)
			.mockResolvedValueOnce(
				jsonResponse({
					grant: 'grant-token',
					login_url: 'https://first.multi-tenant.authrim.com/login?discovery_grant=grant-token'
				})
			);

		const cookies = createCookies();
		const request = new Request('https://multi-tenant.authrim.com/discover?/resolve', {
			method: 'POST',
			body: new URLSearchParams({
				mode: 'tenant_code',
				value: 'first'
			})
		});

		await expect(
			actions.resolve({
				cookies,
				fetch,
				request,
				url: new URL('https://multi-tenant.authrim.com/discover?/resolve')
			} as never)
		).rejects.toMatchObject({
			status: 303,
			location: 'https://first.multi-tenant.authrim.com/login?discovery_grant=grant-token'
		});

		expect(cookies.set).toHaveBeenCalled();
	});

	it('shows the chooser for a single candidate when selection_policy is always_select', async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(
				jsonResponse({
					config: {
						tenant_id: 'default',
						mode: 'discovery_optional',
						discovery_methods: ['email_exact', 'tenant_code', 'tenant_slug'],
						selection_policy: 'always_select',
						allow_manual_tenant_entry: true,
						remember_last_tenant: true,
						redirect_default_login_to_discovery: true,
						require_common_discovery_before_login: true,
						redirect_tenant_discover_to_common_entry: true
					},
					single_tenant_mode: false,
					is_common_entry_host: true,
					common_discover_url: 'https://multi-tenant.authrim.com/discover'
				})
			)
			.mockResolvedValueOnce(
				jsonResponse({
					result: 'resolved',
					candidate: {
						tenant_id: 'first',
						tenant_code: 'first',
						display_name: 'First Tenant',
						login_url: 'https://first.multi-tenant.authrim.com/login',
						source: 'tenant_code'
					}
				})
			);

		const result = await actions.resolve({
			cookies: createCookies(),
			fetch,
			request: new Request('https://multi-tenant.authrim.com/discover?/resolve', {
				method: 'POST',
				body: new URLSearchParams({
					mode: 'tenant_code',
					value: 'first'
				})
			}),
			url: new URL('https://multi-tenant.authrim.com/discover?/resolve')
		} as never);

		expect(result).toMatchObject({
			result: 'multiple',
			candidates: [{ tenant_id: 'first' }]
		});
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it('redirects common-entry invitation discovery success to the resolved tenant signup URL', async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(
				jsonResponse({
					config: {
						tenant_id: 'default',
						mode: 'discovery_optional',
						discovery_methods: ['email_exact', 'tenant_code', 'tenant_slug'],
						selection_policy: 'select_if_multiple',
						allow_manual_tenant_entry: true,
						remember_last_tenant: true,
						redirect_default_login_to_discovery: true,
						require_common_discovery_before_login: true,
						redirect_tenant_discover_to_common_entry: true
					},
					single_tenant_mode: false,
					is_common_entry_host: true,
					common_discover_url: 'https://multi-tenant.authrim.com/discover'
				})
			)
			.mockResolvedValueOnce(
				jsonResponse({
					result: 'resolved',
					invited_email: 'user@example.com',
					candidate: {
						tenant_id: 'first',
						tenant_code: 'first',
						display_name: 'First Tenant',
						login_url: 'https://first.multi-tenant.authrim.com/login',
						source: 'invitation'
					}
				})
			);

		const request = new Request('https://multi-tenant.authrim.com/discover?/resolve', {
			method: 'POST',
			body: new URLSearchParams({
				mode: 'tenant_code',
				value: 'first',
				invite_token: 'invite-123'
			})
		});

		await expect(
			actions.resolve({
				cookies: createCookies(),
				fetch,
				request,
				url: new URL('https://multi-tenant.authrim.com/discover?/resolve')
			} as never)
		).rejects.toMatchObject({
			status: 303,
			location:
				'https://first.multi-tenant.authrim.com/signup?invite_token=invite-123&tenant=First+Tenant&email=user%40example.com'
		});
	});
});

describe('an invitation link where each host serves one tenant', () => {
	const config = {
		config: {
			tenant_id: 'default',
			mode: 'tenant_only',
			discovery_methods: ['tenant_slug'],
			remember_last_tenant: true,
			redirect_tenant_discover_to_common_entry: true
		},
		single_tenant_mode: false,
		is_common_entry_host: false,
		common_discover_url: 'https://id.example.test/discover',
		invitation_tenant: 'host_tenant'
	};
	const open = (search: string, body: unknown, cookies = createCookies()) => {
		const url = new URL(`https://acme.id.example.test/discover${search}`);
		const fetch = vi.fn().mockImplementation(async () => jsonResponse(body));
		return {
			fetch,
			result: Promise.resolve(load({ cookies, fetch, request: new Request(url), url } as never))
		};
	};

	it('opens the sign-up of the same host and asks no tenant directory', async () => {
		const { fetch, result } = open('?invite_token=abc%26x%3D1', config);
		await expect(result).rejects.toMatchObject({
			status: 303,
			location: '/signup?invite_token=abc%26x%3D1'
		});
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it('keeps the language the person chose', async () => {
		const { result } = open(
			'?invite_token=abc',
			config,
			createCookies({ preferredLanguage: 'ja' })
		);
		await expect(result).rejects.toMatchObject({ location: '/signup?invite_token=abc&lang=ja' });
	});

	it('changes nothing where the tenant directory resolves the link', async () => {
		const { invitation_tenant: _, ...directory } = config;
		const { result } = open('?invite_token=abc', directory);
		await expect(result).rejects.toMatchObject({
			location: 'https://id.example.test/discover?invite_token=abc'
		});
	});
});
