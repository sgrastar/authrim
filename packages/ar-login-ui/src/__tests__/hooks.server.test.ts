import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/env/public', () => ({
	PUBLIC_API_PROXY_BACKEND_URL: '',
	PUBLIC_API_BASE_URL: '',
	PUBLIC_AUTHRIM_ISSUER: '',
	PUBLIC_HUMAN_VERIFICATION_PROVIDER: ''
}));
vi.mock('$app/env/private', () => ({
	EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKENS: undefined,
	EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKEN: undefined
}));

function createAuthenticationMethodsResponse(
	provider: 'turnstile' | 'hcaptcha' | 'recaptcha' = 'turnstile',
	enabled = true,
	emailCodeUsage: {
		enabled?: boolean;
		loginEnabled?: boolean;
		signupEnabled?: boolean;
	} = {}
) {
	return {
		methods: {
			emailCode: {
				enabled: emailCodeUsage.enabled ?? false,
				loginEnabled: emailCodeUsage.loginEnabled ?? false,
				signupEnabled: emailCodeUsage.signupEnabled ?? false,
				steps: ['email']
			},
			humanVerification: {
				enabled,
				provider,
				siteKey: enabled ? 'site-key' : null
			}
		},
		meta: {
			cacheTTL: 60,
			revision: 'test'
		}
	};
}

const VALID_ORIGIN_TRIAL_TOKEN = 'A'.repeat(128);

async function runAuthPageRequest(options: {
	pathname: string;
	method?: 'GET' | 'HEAD' | 'POST';
	emailCodeUsage?: {
		enabled?: boolean;
		loginEnabled?: boolean;
		signupEnabled?: boolean;
	};
	platformEnv?: Record<string, unknown>;
	requestHeaders?: Record<string, string>;
	responseContentType?: string;
}) {
	const { emailVerificationOriginTrialHandle } = await import('../hooks.server');
	const url = new URL(options.pathname, 'https://login.example.com');
	const request = new Request(url, {
		method: options.method ?? 'GET',
		headers: options.requestHeaders
	});
	const locals: App.Locals = {
		authenticationMethods: createAuthenticationMethodsResponse(
			'turnstile',
			true,
			options.emailCodeUsage
		) as never
	};
	const event = {
		request,
		url,
		locals,
		platform: { env: options.platformEnv },
		cookies: {
			get: () => undefined,
			set: vi.fn()
		},
		getClientAddress: () => '192.0.2.10'
	};
	let enabledDuringResolve: boolean | undefined;
	const response = await emailVerificationOriginTrialHandle({
		event: event as never,
		resolve: async (resolvedEvent) => {
			enabledDuringResolve = resolvedEvent.locals.emailVerificationProtocolEnabled;
			return new Response(options.method === 'HEAD' ? null : '<!doctype html>', {
				headers: {
					'Content-Type': options.responseContentType ?? 'text/html; charset=utf-8'
				}
			});
		}
	});

	return { response, locals, enabledDuringResolve };
}

describe('Login UI proxy hooks', () => {
	beforeEach(async () => {
		const { clearAuthenticationMethodsServerCache } =
			await import('#lib/server/authentication-methods-cache.js');
		clearAuthenticationMethodsServerCache();
		vi.clearAllMocks();
	});

	it('proxies browser-facing OIDC and SAML protocol paths', async () => {
		const { shouldProxyPath } = await import('../hooks.server');
		expect(shouldProxyPath('/api/v1/auth/direct/session')).toBe(true);
		expect(shouldProxyPath('/auth/login-challenge')).toBe(true);
		expect(shouldProxyPath('/auth/consent')).toBe(true);
		expect(shouldProxyPath('/handoff/finalize')).toBe(true);
		expect(shouldProxyPath('/authorize')).toBe(true);
		expect(shouldProxyPath('/saml/idp/sso')).toBe(true);
		expect(shouldProxyPath('/logout')).toBe(true);
		expect(shouldProxyPath('/api/set-language')).toBe(false);
		expect(shouldProxyPath('/login')).toBe(false);
	});

	it('applies the detected browser locale to the initial document language', async () => {
		const { localeHandle } = await import('../hooks.server');
		const url = new URL('https://login.example.com/login');
		const event = {
			request: new Request(url, { headers: { 'Accept-Language': 'zh-Hant-TW,ja;q=0.8' } }),
			url,
			locals: {
				authenticationMethods: {
					ui: {
						theme: 'dark',
						pageTemplate: { darkColors: { background: '#112233' } }
					}
				}
			},
			cookies: { get: () => undefined, set: vi.fn() }
		};
		let renderedHtml = '';

		await localeHandle({
			event: event as never,
			resolve: async (_event, options) => {
				const transformedHtml = await options?.transformPageChunk?.({
					html: '<html lang="__AUTHRIM_DOCUMENT_LANGUAGE__" dir="__AUTHRIM_DOCUMENT_DIRECTION__" style="background: __AUTHRIM_INITIAL_BACKGROUND__; color-scheme: __AUTHRIM_INITIAL_COLOR_SCHEME__"></html>',
					done: true
				});
				renderedHtml = transformedHtml ?? '';
				return new Response(renderedHtml, { headers: { 'Content-Type': 'text/html' } });
			}
		});

		expect(event.locals).toMatchObject({ locale: 'zh-TW' });
		expect(renderedHtml).toContain('<html lang="zh-TW"');
		expect(renderedHtml).toContain('dir="ltr"');
		expect(renderedHtml).toContain('background: #112233; color-scheme: dark');
		expect(renderedHtml).not.toContain('__AUTHRIM_INITIAL_');
		expect(event.cookies.set).toHaveBeenCalledWith(
			'authrim_theme_hint',
			'dark',
			expect.objectContaining({ path: '/', maxAge: 3600, sameSite: 'lax' })
		);
	});

	it('renders an RTL document from the first response for Arabic', async () => {
		const { localeHandle } = await import('../hooks.server');
		const url = new URL('https://login.example.com/login');
		const event = {
			request: new Request(url, { headers: { 'Accept-Language': 'ar-SA,ar;q=0.9' } }),
			url,
			locals: {},
			cookies: { get: () => undefined, set: vi.fn() }
		};
		let renderedHtml = '';

		await localeHandle({
			event: event as never,
			resolve: async (_event, options) => {
				renderedHtml =
					(await options?.transformPageChunk?.({
						html: '<html lang="__AUTHRIM_DOCUMENT_LANGUAGE__" dir="__AUTHRIM_DOCUMENT_DIRECTION__"></html>',
						done: true
					})) ?? '';
				return new Response(renderedHtml);
			}
		});

		expect(event.locals).toMatchObject({ locale: 'ar' });
		expect(renderedHtml).toContain('<html lang="ar" dir="rtl"');
	});

	it('honors Accept-Language quality values and ignores excluded languages', async () => {
		const { localeHandle } = await import('../hooks.server');
		const url = new URL('https://login.example.com/login');
		const event = {
			request: new Request(url, {
				headers: { 'Accept-Language': 'en;q=0, fr;q=0.4, de-DE;q=0.9' }
			}),
			url,
			locals: {},
			cookies: { get: () => undefined, set: vi.fn() }
		};

		await localeHandle({
			event: event as never,
			resolve: async () => new Response('ok')
		});

		expect(event.locals).toMatchObject({ locale: 'de' });
	});

	it('picks ja for a Japanese browser header that also lists en and fr', async () => {
		const { localeHandle } = await import('../hooks.server');
		for (const header of ['ja', 'ja,en-US;q=0.9,fr;q=0.1', 'ja-JP,ja;q=0.9,fr;q=0.8']) {
			const url = new URL('https://t1.example.com/error?error=invalid_request');
			const event = {
				request: new Request(url, { headers: { 'Accept-Language': header } }),
				url,
				locals: {},
				cookies: { get: () => undefined, set: vi.fn() }
			};

			await localeHandle({
				event: event as never,
				resolve: async () => new Response('ok')
			});

			expect(event.locals, header).toMatchObject({ locale: 'ja' });
		}
	});

	it('does not read the removed legacy lang cookie', async () => {
		const { localeHandle } = await import('../hooks.server');
		const url = new URL('https://login.example.com/login');
		const event = {
			request: new Request(url, { headers: { 'Accept-Language': 'fr-FR' } }),
			url,
			locals: {},
			cookies: {
				get: (name: string) => (name === 'lang' ? 'ja' : undefined),
				set: vi.fn()
			}
		};

		await localeHandle({
			event: event as never,
			resolve: async () => new Response('ok')
		});

		expect(event.locals).toMatchObject({ locale: 'fr' });
	});

	it('prefers a saved user choice over the OIDC locale hint', async () => {
		const { localeHandle } = await import('../hooks.server');
		const url = new URL('https://login.example.com/login?ui_locales=ja%20en');
		const event = {
			request: new Request(url, { headers: { 'Accept-Language': 'de-DE' } }),
			url,
			locals: {},
			cookies: {
				get: (name: string) => (name === 'preferredLanguage' ? 'fr' : undefined),
				set: vi.fn()
			}
		};

		await localeHandle({
			event: event as never,
			resolve: async () => new Response('ok')
		});

		expect(event.locals).toMatchObject({ locale: 'fr' });
	});

	it('uses the first enabled OIDC locale before Accept-Language without persisting the hint', async () => {
		const { localeHandle } = await import('../hooks.server');
		const url = new URL('https://login.example.com/login?ui_locales=unsupported%20zh-Hant-TW%20ja');
		const setCookie = vi.fn();
		const event = {
			request: new Request(url, { headers: { 'Accept-Language': 'de-DE' } }),
			url,
			locals: {},
			cookies: { get: () => undefined, set: setCookie }
		};

		await localeHandle({
			event: event as never,
			resolve: async () => new Response('ok')
		});

		expect(event.locals).toMatchObject({ locale: 'zh-TW' });
		expect(setCookie).not.toHaveBeenCalledWith(
			'preferredLanguage',
			expect.anything(),
			expect.anything()
		);
	});

	it('prefers an explicit lang query over saved, OIDC, and browser preferences', async () => {
		const { localeHandle } = await import('../hooks.server');
		const url = new URL('https://login.example.com/login?lang=ja&ui_locales=fr');
		const event = {
			request: new Request(url, { headers: { 'Accept-Language': 'de-DE' } }),
			url,
			locals: {},
			cookies: {
				get: (name: string) => (name === 'preferredLanguage' ? 'en' : undefined),
				set: vi.fn()
			}
		};

		await localeHandle({
			event: event as never,
			resolve: async () => new Response('ok')
		});

		expect(event.locals).toMatchObject({ locale: 'ja' });
	});

	it('preserves Set-Cookie headers from proxied auth responses', async () => {
		const { buildProxyResponse } = await import('../hooks.server');
		const upstream = new Response(JSON.stringify({ ok: true }), {
			headers: {
				'Content-Type': 'application/json',
				'Set-Cookie': 'authrim_session=sess_123; Path=/; HttpOnly; Secure; SameSite=None'
			}
		});

		const response = buildProxyResponse(upstream);

		expect(response.headers.get('set-cookie')).toContain('authrim_session=sess_123');
		expect(await response.json()).toEqual({ ok: true });
	});

	it('uses PUBLIC_API_BASE_URL as the server-side API backend fallback', async () => {
		const { getConfiguredApiBackendUrl } = await import('../hooks.server');

		expect(
			getConfiguredApiBackendUrl({
				API_BACKEND_URL: '__DISABLED__',
				PUBLIC_API_BASE_URL: 'https://first.multi-tenant.authrim.com'
			})
		).toBe('https://first.multi-tenant.authrim.com');
	});

	it('sets original and forwarded host hints on proxied API requests', async () => {
		const { buildProxyHeaders } = await import('../hooks.server');
		const request = new Request('https://login.multi-tenant.authrim.com/api/auth/discovery', {
			headers: {
				'x-authrim-original-host': 'login.multi-tenant.authrim.com',
				cookie: 'authrim_remembered_tenant=tenant'
			}
		});
		const event = {
			request,
			getClientAddress: () => '192.0.2.10'
		};

		const headers = buildProxyHeaders(
			event as never,
			{ PUBLIC_API_BASE_URL: 'https://first.multi-tenant.authrim.com' },
			'login.multi-tenant.authrim.com'
		);

		expect(headers.get('X-Authrim-Original-Host')).toBe('login.multi-tenant.authrim.com');
		expect(headers.get('X-Authrim-Forwarded-Host')).toBe('login.multi-tenant.authrim.com');
		expect(headers.get('X-Forwarded-Host')).toBe('login.multi-tenant.authrim.com');
		expect(headers.get('Host')).toBe('login.multi-tenant.authrim.com');
		expect(headers.get('Cookie')).toContain('authrim_remembered_tenant');
	});

	it('forwards DPoP proofs without broadening the proxy header allowlist', async () => {
		const { buildProxyHeaders } = await import('../hooks.server');
		const request = new Request('https://login.example.com/authorize', {
			headers: {
				DPoP: 'proof.jwt.value',
				'X-Authrim-Internal-Secret': 'must-not-forward'
			}
		});
		const event = {
			request,
			url: new URL(request.url),
			getClientAddress: () => '192.0.2.10'
		};

		const headers = buildProxyHeaders(event as never, undefined, 'first.test.authrim.com');

		expect(headers.get('DPoP')).toBe('proof.jwt.value');
		expect(headers.get('X-Authrim-Internal-Secret')).toBeNull();
	});

	it('forwards the screen an email-code human verification token came from', async () => {
		const { buildProxyHeaders } = await import('../hooks.server');
		const request = new Request('https://login.example.com/api/v1/auth/direct/email-code/send', {
			method: 'POST',
			headers: { 'X-Authrim-Human-Verification-Action': 'signup' }
		});
		const event = {
			request,
			url: new URL(request.url),
			getClientAddress: () => '192.0.2.10'
		};

		const headers = buildProxyHeaders(event as never, undefined, 'first.test.authrim.com');

		expect(headers.get('X-Authrim-Human-Verification-Action')).toBe('signup');
	});

	it('forwards the Flow interaction a sign-in start belongs to', async () => {
		const { buildProxyHeaders } = await import('../hooks.server');
		const request = new Request(
			'https://login.example.com/api/v1/auth/direct/passkey/login/start',
			{
				method: 'POST',
				headers: { 'X-Authrim-Interaction-Id': 'int-1' }
			}
		);
		const event = {
			request,
			url: new URL(request.url),
			getClientAddress: () => '192.0.2.10'
		};

		const headers = buildProxyHeaders(event as never, undefined, 'first.test.authrim.com');

		expect(headers.get('X-Authrim-Interaction-Id')).toBe('int-1');
	});

	it('preserves binary proxy request bodies and enforces a byte limit', async () => {
		const { readBoundedProxyBody } = await import('../hooks.server');
		const expected = new Uint8Array([0x00, 0xff, 0xfe, 0x41]);
		const accepted = new Request('https://login.example.com/api/upload', {
			method: 'POST',
			body: expected
		});
		const rejected = new Request('https://login.example.com/api/upload', {
			method: 'POST',
			body: new Uint8Array([1, 2, 3, 4, 5])
		});

		const body = await readBoundedProxyBody(accepted, expected.byteLength);

		expect(body).toBeInstanceOf(ArrayBuffer);
		expect(new Uint8Array(body as ArrayBuffer)).toEqual(expected);
		await expect(readBoundedProxyBody(rejected, 4)).resolves.toBe('__TOO_LARGE__');
	});

	it('forwards exact binary bytes through the Service Binding proxy path', async () => {
		const { apiProxyHandle } = await import('../hooks.server');
		const expected = new Uint8Array([0x00, 0xff, 0xfe, 0x41]);
		let upstreamRequest: Request | undefined;
		const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			upstreamRequest = new Request(input, init);
			return new Response('proxied');
		});
		const url = new URL('https://login.example.com/api/upload');
		const event = {
			url,
			request: new Request(url, {
				method: 'POST',
				headers: {
					'content-type': 'application/octet-stream',
					'x-authrim-original-host': 'first.test.authrim.com'
				},
				body: expected
			}),
			platform: {
				env: {
					AR_ROUTER: { fetch },
					PUBLIC_API_BASE_URL: 'https://api.example.com'
				}
			},
			cookies: { get: () => undefined },
			getClientAddress: () => '192.0.2.10'
		};
		const resolve = vi.fn(async () => new Response('resolved'));

		const response = await apiProxyHandle({ event: event as never, resolve });

		expect(response.status).toBe(200);
		expect(fetch).toHaveBeenCalledOnce();
		expect(upstreamRequest).toBeDefined();
		expect(new Uint8Array(await upstreamRequest!.arrayBuffer())).toEqual(expected);
		expect(resolve).not.toHaveBeenCalled();
	});

	it('forwards DPoP through the complete authorization proxy path only', async () => {
		const { apiProxyHandle } = await import('../hooks.server');
		let upstreamRequest: Request | undefined;
		const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			upstreamRequest = new Request(input, init);
			return new Response('proxied');
		});
		const url = new URL('https://login.example.com/authorize');
		const event = {
			url,
			request: new Request(url, {
				headers: {
					DPoP: 'proof.jwt.value',
					'X-Authrim-Internal-Secret': 'must-not-forward',
					'x-authrim-original-host': 'first.test.authrim.com'
				}
			}),
			platform: {
				env: {
					AR_ROUTER: { fetch },
					PUBLIC_API_BASE_URL: 'https://api.example.com'
				}
			},
			cookies: { get: () => undefined },
			getClientAddress: () => '192.0.2.10'
		};

		await apiProxyHandle({
			event: event as never,
			resolve: vi.fn(async () => new Response('resolved'))
		});

		expect(fetch).toHaveBeenCalledOnce();
		expect(upstreamRequest?.headers.get('DPoP')).toBe('proof.jwt.value');
		expect(upstreamRequest?.headers.get('X-Authrim-Internal-Secret')).toBeNull();
	});

	it('rewrites same-origin browser Origin and Referer to the forwarded tenant origin', async () => {
		const { buildProxyHeaders } = await import('../hooks.server');
		const request = new Request('https://login.example.com/api/v1/auth/direct/session', {
			headers: {
				origin: 'https://login.example.com',
				referer: 'https://login.example.com/login?challenge_id=challenge-1'
			}
		});
		const event = {
			request,
			url: new URL(request.url),
			getClientAddress: () => '192.0.2.10'
		};

		const headers = buildProxyHeaders(event as never, undefined, 'first.test.authrim.com');

		expect(headers.get('Origin')).toBe('https://first.test.authrim.com');
		expect(headers.get('X-Authrim-Browser-Origin')).toBe('https://login.example.com');
		expect(headers.get('Referer')).toBe(
			'https://first.test.authrim.com/login?challenge_id=challenge-1'
		);
	});

	it('preserves cross-site browser Origin on proxied API requests', async () => {
		const { buildProxyHeaders } = await import('../hooks.server');
		const request = new Request('https://login.example.com/api/v1/auth/direct/session', {
			headers: {
				origin: 'https://evil.example.com',
				referer: 'https://evil.example.com/form'
			}
		});
		const event = {
			request,
			url: new URL(request.url),
			getClientAddress: () => '192.0.2.10'
		};

		const headers = buildProxyHeaders(event as never, undefined, 'first.test.authrim.com');

		expect(headers.get('Origin')).toBe('https://evil.example.com');
		expect(headers.get('X-Authrim-Browser-Origin')).toBeNull();
		expect(headers.get('Referer')).toBe('https://evil.example.com/form');
	});

	it('redirects direct Account Page requests on the Login UI host to the public API origin', async () => {
		const { getAccountPageCanonicalRedirectUrl } =
			await import('#lib/server/account-canonical-url.js');
		const request = new Request('https://login.example.com/account/security?tab=passkeys');
		const event = {
			request,
			url: new URL(request.url)
		};

		expect(
			getAccountPageCanonicalRedirectUrl(event as never, {
				PUBLIC_AUTHRIM_ISSUER: 'https://first.example.com'
			})
		).toBe('https://first.example.com/account/security?tab=passkeys');
	});

	it('uses the request Host header when the runtime URL has already been normalized', async () => {
		const { getAccountPageCanonicalRedirectUrl } =
			await import('#lib/server/account-canonical-url.js');
		const request = new Request('https://first.example.com/account/security', {
			headers: {
				host: 'login.example.com'
			}
		});
		const event = {
			request,
			url: new URL(request.url)
		};

		expect(
			getAccountPageCanonicalRedirectUrl(event as never, {
				PUBLIC_AUTHRIM_ISSUER: 'https://first.example.com'
			})
		).toBe('https://first.example.com/account/security');
	});

	it('keeps router-proxied Account Page requests on their original tenant host', async () => {
		const { getAccountPageCanonicalRedirectUrl } =
			await import('#lib/server/account-canonical-url.js');
		const request = new Request('https://phase9-ar-login-ui.example.workers.dev/account/security', {
			headers: {
				'x-authrim-original-host': 'second.example.com'
			}
		});
		const event = {
			request,
			url: new URL(request.url)
		};

		expect(
			getAccountPageCanonicalRedirectUrl(event as never, {
				PUBLIC_AUTHRIM_ISSUER: 'https://first.example.com'
			})
		).toBeNull();
	});

	it('redirects direct Account Page requests even when the original host header repeats the request host', async () => {
		const { getAccountPageCanonicalRedirectUrl } =
			await import('#lib/server/account-canonical-url.js');
		const request = new Request('https://login.example.com/account/security', {
			headers: {
				'x-authrim-original-host': 'login.example.com'
			}
		});
		const event = {
			request,
			url: new URL(request.url)
		};

		expect(
			getAccountPageCanonicalRedirectUrl(event as never, {
				PUBLIC_AUTHRIM_ISSUER: 'https://first.example.com'
			})
		).toBe('https://first.example.com/account/security');
	});

	it('keeps Account Page requests already on the public API origin', async () => {
		const { getAccountPageCanonicalRedirectUrl } =
			await import('#lib/server/account-canonical-url.js');
		const request = new Request('https://first.example.com/account');
		const event = {
			request,
			url: new URL(request.url)
		};

		expect(
			getAccountPageCanonicalRedirectUrl(event as never, {
				PUBLIC_AUTHRIM_ISSUER: 'https://first.example.com'
			})
		).toBeNull();
	});

	it('uses tenant_host query parameter before the configured API base host', async () => {
		const { getForwardedHost } = await import('../hooks.server');
		const event = {
			request: new Request('https://login.example.com/login?tenant_host=second.test.authrim.com'),
			url: new URL('https://login.example.com/login?tenant_host=second.test.authrim.com'),
			cookies: { get: () => undefined }
		};

		expect(
			getForwardedHost(event as never, {
				PUBLIC_API_BASE_URL: 'https://first.test.authrim.com'
			})
		).toBe('second.test.authrim.com');
	});

	it('uses the short-lived login tenant cookie for proxied auth requests', async () => {
		const { getForwardedHost } = await import('../hooks.server');
		const { LOGIN_TENANT_HOST_COOKIE } = await import('#lib/discovery-session.js');
		const event = {
			request: new Request('https://login.example.com/api/auth/authentication-methods'),
			url: new URL('https://login.example.com/api/auth/authentication-methods'),
			cookies: {
				get: (name: string) =>
					name === LOGIN_TENANT_HOST_COOKIE ? 'second.test.authrim.com' : undefined
			}
		};

		expect(
			getForwardedHost(event as never, {
				PUBLIC_API_BASE_URL: 'https://first.test.authrim.com'
			})
		).toBe('second.test.authrim.com');
	});

	it('uses the login tenant cookie before a router-provided Login UI original host', async () => {
		const { getForwardedHost } = await import('../hooks.server');
		const { LOGIN_TENANT_HOST_COOKIE } = await import('#lib/discovery-session.js');
		const event = {
			request: new Request('https://login.example.com/api/auth/authentication-methods', {
				headers: { 'x-authrim-original-host': 'login.example.com' }
			}),
			url: new URL('https://login.example.com/api/auth/authentication-methods'),
			cookies: {
				get: (name: string) =>
					name === LOGIN_TENANT_HOST_COOKIE ? 'second.test.authrim.com' : undefined
			}
		};

		expect(
			getForwardedHost(event as never, {
				PUBLIC_API_BASE_URL: 'https://first.test.authrim.com'
			})
		).toBe('second.test.authrim.com');
	});

	it('keeps the router-selected tenant host despite a stale shared-login cookie', async () => {
		const { getForwardedHost } = await import('../hooks.server');
		const { LOGIN_TENANT_HOST_COOKIE } = await import('#lib/discovery-session.js');
		const event = {
			request: new Request('https://login.example.com/login', {
				headers: { 'x-authrim-original-host': 'first.test.authrim.com' }
			}),
			url: new URL('https://login.example.com/login'),
			cookies: {
				get: (name: string) =>
					name === LOGIN_TENANT_HOST_COOKIE ? 'second.test.authrim.com' : undefined
			}
		};

		expect(
			getForwardedHost(event as never, {
				PUBLIC_API_BASE_URL: 'https://first.test.authrim.com'
			})
		).toBe('first.test.authrim.com');
	});

	it('preserves tenant selection on a shared login host proxied to an internal Worker host', async () => {
		const { getForwardedHost } = await import('../hooks.server');
		const { LOGIN_TENANT_HOST_COOKIE } = await import('#lib/discovery-session.js');
		const event = {
			request: new Request(
				'https://login-worker.example.workers.dev/api/auth/authentication-methods',
				{
					headers: {
						'x-authrim-original-host': 'login.example.com',
						'x-authrim-shared-login-host': 'true'
					}
				}
			),
			url: new URL('https://login-worker.example.workers.dev/api/auth/authentication-methods'),
			cookies: {
				get: (name: string) =>
					name === LOGIN_TENANT_HOST_COOKIE ? 'second.test.authrim.com' : undefined
			}
		};
		expect(getForwardedHost(event as never)).toBe('second.test.authrim.com');
	});

	it('targets the forwarded tenant host when using the router service binding', async () => {
		const { resolveHumanVerificationProviderForRequest } = await import('../hooks.server');
		const fetch = vi.fn(async (_input: Request | string, _init?: RequestInit) =>
			Response.json(createAuthenticationMethodsResponse('turnstile'))
		);
		const event = {
			request: new Request('https://login.example.com/login?tenant_host=second.test.authrim.com'),
			url: new URL('https://login.example.com/login?tenant_host=second.test.authrim.com'),
			cookies: { get: () => undefined },
			getClientAddress: () => '192.0.2.10'
		};

		const provider = await resolveHumanVerificationProviderForRequest(event as never, {
			PUBLIC_API_BASE_URL: 'https://first.test.authrim.com',
			AR_ROUTER: { fetch }
		});

		expect(provider).toBe('turnstile');
		expect(fetch).toHaveBeenCalledTimes(1);
		const [input, init] = fetch.mock.calls[0];
		expect(input).toBe('https://second.test.authrim.com/api/auth/authentication-methods');
		expect(new Headers(init?.headers).get('x-authrim-forwarded-host')).toBe(
			'second.test.authrim.com'
		);
	});

	it('fetches the Login UI theme before rendering an auth page', async () => {
		const { fetchAuthenticationMethodsForPageRequest, shouldPrefetchLoginUITheme } =
			await import('../hooks.server');
		const fetch = vi.fn(async (_input: Request | string, _init?: RequestInit) =>
			Response.json(createAuthenticationMethodsResponse('turnstile'))
		);
		const event = {
			request: new Request('https://login.example.com/login?tenant_host=second.test.authrim.com'),
			url: new URL('https://login.example.com/login?tenant_host=second.test.authrim.com'),
			cookies: { get: () => undefined },
			getClientAddress: () => '192.0.2.10'
		};

		const result = await fetchAuthenticationMethodsForPageRequest(event as never, {
			PUBLIC_API_BASE_URL: 'https://first.test.authrim.com',
			AR_ROUTER: { fetch }
		});

		expect(result?.meta.revision).toBe('test');
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(fetch.mock.calls[0][0]).toBe(
			'https://second.test.authrim.com/api/auth/authentication-methods'
		);
		expect(shouldPrefetchLoginUITheme('/login')).toBe(true);
		expect(shouldPrefetchLoginUITheme('/discover')).toBe(false);
	});

	it('bootstraps the published account composition through the router binding', async () => {
		const { fetchAccountPageInitialDataForPageRequest } = await import('../hooks.server');
		const capabilities = {
			capabilities: [],
			sections: [],
			theme: {
				version: 1,
				scope: 'account',
				source: 'test',
				account_page_overrides_supported: true,
				planned_tokens: []
			},
			account_page: {
				definition: {
					schema_version: 'authrim.account_page.v1',
					screens: [
						{
							id: 'profile-placement',
							screen_key: 'account-profile',
							width: 'half',
							enabled: true,
							condition: 'always'
						}
					]
				},
				screens: [],
				version: 1,
				published_at: '2026-08-09T00:00:00.000Z'
			}
		};
		const fetch = vi.fn(async (_input: Request | string, _init?: RequestInit) =>
			Response.json(capabilities)
		);
		const url = new URL('https://first.test.authrim.com/account');
		const event = {
			request: new Request(url, {
				headers: {
					Cookie: 'authrim_session=session-1',
					'Accept-Language': 'ja-JP'
				}
			}),
			url,
			cookies: { get: () => undefined },
			getClientAddress: () => '192.0.2.10'
		};

		const result = await fetchAccountPageInitialDataForPageRequest(event as never, {
			PUBLIC_API_BASE_URL: 'https://first.test.authrim.com',
			AR_ROUTER: { fetch }
		});

		expect(result.capabilitiesResolved).toBe(true);
		expect(result.capabilities).toEqual(capabilities);
		expect(fetch).toHaveBeenCalledTimes(1);
		const [input, init] = fetch.mock.calls[0];
		expect(input).toBe('https://first.test.authrim.com/api/account/capabilities');
		const headers = new Headers(init?.headers);
		expect(headers.get('cookie')).toBe('authrim_session=session-1');
		expect(headers.get('accept-language')).toBe('ja-JP');
		expect(headers.get('x-authrim-ui-proxy')).toBe('login-ui');
	});

	it('bootstraps the configured theme for plain login and signup documents', async () => {
		const {
			resolveInitialLoginUIAppearance,
			shouldBootstrapLoginUITheme,
			shouldResolveLoginChallengeThemeTarget
		} = await import('../hooks.server');

		expect(shouldBootstrapLoginUITheme('/login')).toBe(true);
		expect(shouldBootstrapLoginUITheme('/signup')).toBe(true);
		for (const pathname of [
			'/callback',
			'/ciba',
			'/consent',
			'/device',
			'/device/authorize',
			'/error',
			'/logged-out',
			'/logout-complete',
			'/reauth',
			'/verify-email-code'
		]) {
			expect(shouldBootstrapLoginUITheme(pathname)).toBe(true);
		}
		expect(shouldBootstrapLoginUITheme('/discover')).toBe(false);
		expect(shouldResolveLoginChallengeThemeTarget('/login')).toBe(true);
		expect(shouldResolveLoginChallengeThemeTarget('/signup')).toBe(true);
		expect(shouldResolveLoginChallengeThemeTarget('/account')).toBe(false);
		// Dark mode opens on the background set for dark mode; the light one is not used there.
		expect(
			resolveInitialLoginUIAppearance({
				ui: {
					theme: 'dark',
					pageTemplate: { backgroundColor: '#112233', darkColors: { background: '#223344' } }
				}
			} as never)
		).toEqual({ background: '#223344', colorScheme: 'dark' });
		expect(
			resolveInitialLoginUIAppearance({
				ui: { theme: 'dark', pageTemplate: { backgroundColor: '#112233' } }
			} as never)
		).toEqual({ background: '#0a0a0b', colorScheme: 'dark' });
		expect(
			resolveInitialLoginUIAppearance({
				ui: {
					theme: 'auto',
					pageTemplate: { backgroundColor: '#112233', darkColors: { background: '#223344' } }
				}
			} as never)
		).toEqual({ background: '#112233', colorScheme: 'light dark', darkBackground: '#223344' });
		// Without a configured colour: the page background of the theme template in the mode
		// (Clean when none is set), as app.css paints it.
		expect(resolveInitialLoginUIAppearance(null)).toEqual({
			background: '#ffffff',
			colorScheme: 'light'
		});
		expect(resolveInitialLoginUIAppearance(null, { theme: 'dark' })).toEqual({
			background: '#0a0a0b',
			colorScheme: 'dark'
		});
		expect(
			resolveInitialLoginUIAppearance({ ui: { theme: 'light', themeTemplate: 'classic' } } as never)
		).toEqual({ background: '#eeeae3', colorScheme: 'light' });
		expect(
			resolveInitialLoginUIAppearance({
				ui: { theme: 'dark', themeTemplate: 'fullbleed-glass' }
			} as never)
		).toEqual({ background: '#121210', colorScheme: 'dark' });
	});

	it('opens an auto tenant in the visitor’s last mode', async () => {
		const { resolveInitialLoginUIAppearance } = await import('../hooks.server');
		const auto = { ui: { theme: 'auto', pageTemplate: { palette: 'clean' } } } as never;

		expect(resolveInitialLoginUIAppearance(auto, { theme: 'dark' })).toEqual({
			background: '#0a0a0b',
			colorScheme: 'dark'
		});
		expect(resolveInitialLoginUIAppearance(auto, { theme: 'light' })).toEqual({
			background: '#ffffff',
			colorScheme: 'light'
		});
		// No usable hint: light, and the system's colour scheme takes over. The dark first-frame
		// colour is given for the script that settles the mode before the first paint.
		for (const hint of [undefined, { theme: null }, { theme: 'sepia' }]) {
			expect(resolveInitialLoginUIAppearance(auto, hint)).toEqual({
				background: '#ffffff',
				colorScheme: 'light dark',
				darkBackground: '#0a0a0b'
			});
		}
		// A hint (or any tenant that names a mode) needs no script.
		expect(resolveInitialLoginUIAppearance(auto, { theme: 'dark' })).not.toHaveProperty(
			'darkBackground'
		);
		// `auto` cannot be fixed: a stored themeFixed changes nothing, the hint is still used.
		expect(
			resolveInitialLoginUIAppearance(
				{ ui: { theme: 'auto', themeFixed: true, pageTemplate: { palette: 'clean' } } } as never,
				{ theme: 'dark' }
			)
		).toEqual({ background: '#0a0a0b', colorScheme: 'dark' });
	});

	it('adds the first-paint script only for an auto tenant without a hint', async () => {
		const { localeHandle } = await import('../hooks.server');
		const render = async (theme: string, hint?: string) => {
			const url = new URL('https://login.example.com/login');
			const event = {
				request: new Request(url),
				url,
				locals: { authenticationMethods: { ui: { theme, pageTemplate: { palette: 'clean' } } } },
				cookies: {
					get: (name: string) => (name === 'authrim_theme_hint' ? hint : undefined),
					set: vi.fn()
				}
			};
			let html = '';
			await localeHandle({
				event: event as never,
				resolve: async (_event, options) => {
					html =
						(await options?.transformPageChunk?.({
							html: '<body>__AUTHRIM_THEME_FIRST_PAINT__</body>',
							done: true
						})) ?? '';
					return new Response(html, { headers: { 'Content-Type': 'text/html' } });
				}
			});
			return html;
		};

		const first = await render('auto');
		expect(first).toContain('<script>');
		expect(first).toContain('"#0a0a0b"');
		expect(first).not.toContain('__AUTHRIM_');
		for (const html of [
			await render('auto', 'dark'),
			await render('auto', 'light'),
			await render('light'),
			await render('dark')
		]) {
			expect(html).toBe('<body></body>');
		}
	});

	it('paints the first frame with the palette, and falls back as the page does', async () => {
		const { resolveInitialLoginUIAppearance } = await import('../hooks.server');
		const light = (ui: object) =>
			resolveInitialLoginUIAppearance({ ui: { theme: 'light', ...ui } } as never).background;

		expect(light({ pageTemplate: { palette: 'clean' } })).toBe('#ffffff');
		expect(light({ pageTemplate: { palette: 'swiss-grid' } })).toBe('#f6f5f1');
		expect(light({ pageTemplate: { palette: 'glass' } })).toBe('#e9ecf2');
		expect(light({ pageTemplate: { palette: 'clear-glass' } })).toBe('#dce3e9');
		// An unknown palette is read through the pre-palette name, as the page store reads it.
		expect(light({ pageTemplate: { palette: 'unknown' }, themeTemplate: 'classic' })).toBe(
			'#eeeae3'
		);
		expect(light({ pageTemplate: { palette: '' }, themeTemplate: 'classic' })).toBe('#eeeae3');
	});

	it('skips server-side theme bootstrap for same-origin plain /login', async () => {
		const { shouldBootstrapLoginUIThemeForRequest } = await import('../hooks.server');
		const url = new URL('https://first.test.authrim.com/login');
		const event = {
			request: new Request(url),
			url,
			platform: {
				env: {
					PUBLIC_API_BASE_URL: 'https://first.test.authrim.com',
					PUBLIC_AUTHRIM_ISSUER: 'https://first.test.authrim.com'
				}
			},
			cookies: { get: () => undefined }
		};

		expect(
			shouldBootstrapLoginUIThemeForRequest(event as never, {
				PUBLIC_API_BASE_URL: 'https://first.test.authrim.com',
				PUBLIC_AUTHRIM_ISSUER: 'https://first.test.authrim.com'
			})
		).toBe(false);
	});

	it('keeps server-side theme bootstrap for protocol login and signup documents', async () => {
		const { shouldBootstrapLoginUIThemeForRequest } = await import('../hooks.server');
		const loginUrl = new URL('https://first.test.authrim.com/login?challenge_id=challenge-1');
		const signupUrl = new URL('https://first.test.authrim.com/signup');
		const platformEnv = {
			PUBLIC_API_BASE_URL: 'https://first.test.authrim.com',
			PUBLIC_AUTHRIM_ISSUER: 'https://first.test.authrim.com'
		};

		expect(
			shouldBootstrapLoginUIThemeForRequest(
				{
					request: new Request(loginUrl),
					url: loginUrl,
					platform: { env: platformEnv },
					cookies: { get: () => undefined }
				} as never,
				platformEnv
			)
		).toBe(true);
		expect(
			shouldBootstrapLoginUIThemeForRequest(
				{
					request: new Request(signupUrl),
					url: signupUrl,
					platform: { env: platformEnv },
					cookies: { get: () => undefined }
				} as never,
				platformEnv
			)
		).toBe(true);
	});

	it('keeps plain /login theme bootstrap when an Origin-Trial token is configured', async () => {
		const { shouldBootstrapLoginUIThemeForRequest } = await import('../hooks.server');
		const url = new URL('https://first.test.authrim.com/login');
		const event = {
			request: new Request(url),
			url,
			platform: {
				env: {
					PUBLIC_API_BASE_URL: 'https://first.test.authrim.com',
					EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKEN: VALID_ORIGIN_TRIAL_TOKEN
				}
			},
			cookies: { get: () => undefined }
		};

		expect(
			shouldBootstrapLoginUIThemeForRequest(event as never, {
				PUBLIC_API_BASE_URL: 'https://first.test.authrim.com',
				EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKEN: VALID_ORIGIN_TRIAL_TOKEN
			})
		).toBe(true);
	});

	it('resolves the challenge client before fetching an overridden Login UI theme', async () => {
		const {
			fetchAuthenticationMethodsForPageRequest,
			fetchLoginChallengeThemeTargetForPageRequest
		} = await import('../hooks.server');
		const fetch = vi.fn(async (input: Request | string, _init?: RequestInit) =>
			String(input).includes('/auth/login-challenge')
				? Response.json({ client: { client_id: 'client-123' } })
				: Response.json(createAuthenticationMethodsResponse('turnstile'))
		);
		const event = {
			request: new Request(
				'https://login.example.com/login?tenant_host=second.test.authrim.com&challenge_id=challenge-1'
			),
			url: new URL(
				'https://login.example.com/login?tenant_host=second.test.authrim.com&challenge_id=challenge-1'
			),
			cookies: { get: () => undefined },
			getClientAddress: () => '192.0.2.10'
		};
		const platformEnv = {
			PUBLIC_API_BASE_URL: 'https://first.test.authrim.com',
			AR_ROUTER: { fetch }
		};

		const target = await fetchLoginChallengeThemeTargetForPageRequest(event as never, platformEnv);
		await fetchAuthenticationMethodsForPageRequest(event as never, platformEnv, target?.clientId);

		expect(target).toEqual({ challengeId: 'challenge-1', valid: true, clientId: 'client-123' });
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(fetch.mock.calls[1][0]).toBe(
			'https://second.test.authrim.com/api/auth/authentication-methods?client_id=client-123'
		);
	});

	it('accepts DCR-generated client identifiers up to the shared 256-character limit', async () => {
		const { fetchLoginChallengeThemeTargetForPageRequest } = await import('../hooks.server');
		const clientId = `client_${'a'.repeat(128)}`;
		const fetch = vi.fn(async () => Response.json({ client: { client_id: clientId } }));
		const event = {
			request: new Request(
				'https://login.example.com/login?tenant_host=second.test.authrim.com&challenge_id=challenge-dcr'
			),
			url: new URL(
				'https://login.example.com/login?tenant_host=second.test.authrim.com&challenge_id=challenge-dcr'
			),
			cookies: { get: () => undefined },
			getClientAddress: () => '192.0.2.10'
		};

		const target = await fetchLoginChallengeThemeTargetForPageRequest(event as never, {
			PUBLIC_API_BASE_URL: 'https://first.test.authrim.com',
			AR_ROUTER: { fetch }
		});

		expect(target).toEqual({ challengeId: 'challenge-dcr', valid: true, clientId });
	});

	it.each([
		['the challenge of a SAML request, which names no client', { protocol: 'saml' }, true],
		// A response with neither a client nor the SAML marker is not a usable challenge.
		['a response that names no client and is not a SAML challenge', {}, false]
	])('reads %s', async (_name, body, valid) => {
		const { fetchLoginChallengeThemeTargetForPageRequest } = await import('../hooks.server');
		const fetch = vi.fn(async () => Response.json(body));
		const event = {
			request: new Request('https://login.example.com/login?challenge_id=challenge-saml'),
			url: new URL('https://login.example.com/login?challenge_id=challenge-saml'),
			cookies: { get: () => undefined },
			getClientAddress: () => '192.0.2.10'
		};

		const target = await fetchLoginChallengeThemeTargetForPageRequest(event as never, {
			PUBLIC_API_BASE_URL: 'https://first.test.authrim.com',
			AR_ROUTER: { fetch }
		});

		expect(target).toEqual({ challengeId: 'challenge-saml', valid, clientId: null });
	});

	it('rejects challenge client identifiers above the shared 256-character limit', async () => {
		const { fetchLoginChallengeThemeTargetForPageRequest } = await import('../hooks.server');
		const fetch = vi.fn(async () =>
			Response.json({ client: { client_id: `client_${'a'.repeat(250)}` } })
		);
		const event = {
			request: new Request(
				'https://login.example.com/login?tenant_host=second.test.authrim.com&challenge_id=challenge-too-long'
			),
			url: new URL(
				'https://login.example.com/login?tenant_host=second.test.authrim.com&challenge_id=challenge-too-long'
			),
			cookies: { get: () => undefined },
			getClientAddress: () => '192.0.2.10'
		};

		const target = await fetchLoginChallengeThemeTargetForPageRequest(event as never, {
			PUBLIC_API_BASE_URL: 'https://first.test.authrim.com',
			AR_ROUTER: { fetch }
		});

		expect(target).toEqual({
			challengeId: 'challenge-too-long',
			valid: false,
			clientId: null
		});
	});

	it('does not share a never-settling authentication methods loader across requests', async () => {
		const { getCachedAuthenticationMethods } =
			await import('#lib/server/authentication-methods-cache.js');
		let callCount = 0;
		let resolveFirstLoaderStarted: (() => void) | undefined;
		let resolveFirstLoader:
			| ((value: Awaited<ReturnType<typeof getCachedAuthenticationMethods>>) => void)
			| undefined;
		const firstLoaderStarted = new Promise<void>((resolve) => {
			resolveFirstLoaderStarted = resolve;
		});
		const loader = vi.fn(() => {
			callCount += 1;
			if (callCount === 1) {
				resolveFirstLoaderStarted?.();
				return new Promise<Awaited<ReturnType<typeof getCachedAuthenticationMethods>>>(
					(resolve) => {
						resolveFirstLoader = resolve;
					}
				);
			}

			return Promise.resolve(createAuthenticationMethodsResponse('turnstile') as never);
		});

		const first = getCachedAuthenticationMethods('tenant-a', loader);
		await firstLoaderStarted;

		const second = getCachedAuthenticationMethods('tenant-a', loader);
		const secondResult = await Promise.race([
			second,
			new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 50))
		]);

		resolveFirstLoader?.(createAuthenticationMethodsResponse('hcaptcha') as never);
		await first;

		if (secondResult === 'timeout') {
			await second;
			throw new Error('second request waited on the first pending authentication methods loader');
		}

		expect(secondResult?.methods.humanVerification.provider).toBe('turnstile');
		expect(loader).toHaveBeenCalledTimes(2);
	});

	it('does not use the login tenant cookie for common discovery config requests', async () => {
		const { getForwardedHost } = await import('../hooks.server');
		const { LOGIN_TENANT_HOST_COOKIE } = await import('#lib/discovery-session.js');
		const event = {
			request: new Request('https://login.example.com/api/auth/discovery'),
			url: new URL('https://login.example.com/api/auth/discovery'),
			cookies: {
				get: (name: string) =>
					name === LOGIN_TENANT_HOST_COOKIE ? 'second.test.authrim.com' : undefined
			}
		};

		expect(
			getForwardedHost(event as never, {
				PUBLIC_API_BASE_URL: 'https://first.test.authrim.com'
			})
		).toBe('login.example.com');
	});

	it('adds Turnstile CSP origins only when Turnstile is enabled', async () => {
		const { buildContentSecurityPolicy } = await import('../hooks.server');

		const disabled = buildContentSecurityPolicy(undefined, null);
		const enabled = buildContentSecurityPolicy(undefined, 'turnstile');

		expect(disabled).not.toContain('https://challenges.cloudflare.com');
		expect(disabled).toContain('https://static.cloudflareinsights.com');
		expect(enabled).toContain(
			"script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com https://challenges.cloudflare.com"
		);
		expect(enabled).toContain('https://static.cloudflareinsights.com');
		expect(enabled).toContain("frame-src 'self' https://challenges.cloudflare.com");
		// The statement text framed on the consent step is from this origin.
		expect(disabled).toContain("frame-src 'self'");
	});

	it('adds hCaptcha and reCAPTCHA CSP origins only for the selected provider', async () => {
		const { buildContentSecurityPolicy } = await import('../hooks.server');

		const hcaptcha = buildContentSecurityPolicy(undefined, 'hcaptcha');
		const recaptcha = buildContentSecurityPolicy(undefined, 'recaptcha');

		expect(hcaptcha).toContain('https://hcaptcha.com');
		expect(hcaptcha).toContain('https://*.hcaptcha.com');
		expect(hcaptcha).not.toContain('https://www.google.com');
		expect(recaptcha).toContain('https://www.google.com');
		expect(recaptcha).toContain('https://www.gstatic.com');
		expect(recaptcha).not.toContain('https://hcaptcha.com');
	});

	it('can build an auth-shell CSP that allows all supported CAPTCHA providers', async () => {
		const { buildContentSecurityPolicy } = await import('../hooks.server');

		const csp = buildContentSecurityPolicy(undefined, 'all');

		expect(csp).toContain('https://challenges.cloudflare.com');
		expect(csp).toContain('https://hcaptcha.com');
		expect(csp).toContain('https://*.hcaptcha.com');
		expect(csp).toContain('https://www.google.com');
		expect(csp).toContain('https://www.gstatic.com');
	});

	it('removes Turnstile CSP origins when the Turnstile plugin is disabled', async () => {
		const { buildContentSecurityPolicy, resolveHumanVerificationProviderForRequest } =
			await import('../hooks.server');
		const event = {
			request: new Request('https://login.example.com/login'),
			url: new URL('https://login.example.com/login'),
			cookies: { get: () => undefined },
			getClientAddress: () => '192.0.2.10'
		};
		const platformEnv = {
			AR_ROUTER: {
				fetch: vi.fn(async () =>
					Response.json({
						methods: {
							humanVerification: {
								enabled: false,
								provider: 'turnstile',
								siteKey: null
							}
						}
					})
				)
			}
		};

		const provider = await resolveHumanVerificationProviderForRequest(event as never, platformEnv);
		const csp = buildContentSecurityPolicy(platformEnv, provider);

		expect(provider).toBeNull();
		expect(csp).not.toContain('https://challenges.cloudflare.com');
		expect(csp).toContain('https://static.cloudflareinsights.com');
	});

	it('caches the CSP human verification lookup per forwarded tenant host', async () => {
		const { resolveHumanVerificationProviderForRequest } = await import('../hooks.server');
		const event = {
			request: new Request('https://login.example.com/login', {
				headers: {
					'x-authrim-original-host': 'tenant.example.com'
				}
			}),
			url: new URL('https://login.example.com/login'),
			cookies: { get: () => undefined },
			getClientAddress: () => '192.0.2.10'
		};
		const fetch = vi.fn(async () =>
			Response.json(createAuthenticationMethodsResponse('turnstile'))
		);
		const platformEnv = {
			PUBLIC_API_BASE_URL: 'https://api.example.com',
			AR_ROUTER: { fetch }
		};

		const first = await resolveHumanVerificationProviderForRequest(event as never, platformEnv);
		const second = await resolveHumanVerificationProviderForRequest(event as never, platformEnv);

		expect(first).toBe('turnstile');
		expect(second).toBe('turnstile');
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it('does not share cached CSP human verification lookups across tenant hosts', async () => {
		const { resolveHumanVerificationProviderForRequest } = await import('../hooks.server');
		const platformEnv = {
			PUBLIC_API_BASE_URL: 'https://api.example.com',
			AR_ROUTER: {
				fetch: vi
					.fn()
					.mockResolvedValueOnce(Response.json(createAuthenticationMethodsResponse('turnstile')))
					.mockResolvedValueOnce(Response.json(createAuthenticationMethodsResponse('hcaptcha')))
			}
		};
		const firstEvent = {
			request: new Request('https://login.example.com/login', {
				headers: { 'x-authrim-original-host': 'first.example.com' }
			}),
			url: new URL('https://login.example.com/login'),
			cookies: { get: () => undefined },
			getClientAddress: () => '192.0.2.10'
		};
		const secondEvent = {
			request: new Request('https://login.example.com/login', {
				headers: { 'x-authrim-original-host': 'second.example.com' }
			}),
			url: new URL('https://login.example.com/login'),
			cookies: { get: () => undefined },
			getClientAddress: () => '192.0.2.10'
		};

		const first = await resolveHumanVerificationProviderForRequest(
			firstEvent as never,
			platformEnv
		);
		const second = await resolveHumanVerificationProviderForRequest(
			secondEvent as never,
			platformEnv
		);

		expect(first).toBe('turnstile');
		expect(second).toBe('hcaptcha');
		expect(platformEnv.AR_ROUTER.fetch).toHaveBeenCalledTimes(2);
	});

	it('does not share pending CSP human verification lookups across concurrent requests', async () => {
		const { resolveHumanVerificationProviderForRequest } = await import('../hooks.server');
		const event = {
			request: new Request('https://login.example.com/login', {
				headers: {
					'x-authrim-original-host': 'tenant.example.com'
				}
			}),
			url: new URL('https://login.example.com/login'),
			cookies: { get: () => undefined },
			getClientAddress: () => '192.0.2.10'
		};
		const fetch = vi.fn(
			() =>
				new Promise<Response>((resolve) => {
					setTimeout(
						() => resolve(Response.json(createAuthenticationMethodsResponse('recaptcha'))),
						1
					);
				})
		);
		const platformEnv = {
			PUBLIC_API_BASE_URL: 'https://api.example.com',
			AR_ROUTER: { fetch }
		};

		const [first, second] = await Promise.all([
			resolveHumanVerificationProviderForRequest(event as never, platformEnv),
			resolveHumanVerificationProviderForRequest(event as never, platformEnv)
		]);

		expect(first).toBe('recaptcha');
		expect(second).toBe('recaptcha');
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it.each([
		{
			label: 'GET /login with an exact origin token',
			pathname: '/login',
			method: 'GET' as const,
			emailCodeUsage: { enabled: true, loginEnabled: true },
			tokenMapKey: 'https://login.example.com'
		},
		{
			label: 'HEAD /signup with an exact origin token',
			pathname: '/signup',
			method: 'HEAD' as const,
			emailCodeUsage: { enabled: true, signupEnabled: true },
			tokenMapKey: 'https://login.example.com'
		}
	])(
		'adds Origin-Trial and enables the protocol for $label',
		async ({ pathname, method, emailCodeUsage, tokenMapKey }) => {
			const result = await runAuthPageRequest({
				pathname,
				method,
				emailCodeUsage,
				platformEnv: {
					EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKENS: JSON.stringify({
						[tokenMapKey]: `  ${VALID_ORIGIN_TRIAL_TOKEN}  `
					})
				}
			});

			expect(result.response.headers.get('Origin-Trial')).toBe(VALID_ORIGIN_TRIAL_TOKEN);
			expect(result.enabledDuringResolve).toBe(true);
			expect(result.locals.emailVerificationProtocolEnabled).toBe(true);
		}
	);

	it('uses the single-origin fallback token when no token map is configured', async () => {
		const result = await runAuthPageRequest({
			pathname: '/login',
			emailCodeUsage: { enabled: true, loginEnabled: true },
			platformEnv: {
				EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKEN: VALID_ORIGIN_TRIAL_TOKEN
			}
		});

		expect(result.response.headers.get('Origin-Trial')).toBe(VALID_ORIGIN_TRIAL_TOKEN);
		expect(result.enabledDuringResolve).toBe(true);
	});

	it('matches a router-proxied page against its exact original browser origin', async () => {
		const result = await runAuthPageRequest({
			pathname: '/login',
			emailCodeUsage: { enabled: true, loginEnabled: true },
			requestHeaders: {
				'x-authrim-original-host': 'tenant.example.com'
			},
			platformEnv: {
				EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKENS: JSON.stringify({
					'https://tenant.example.com': VALID_ORIGIN_TRIAL_TOKEN
				})
			}
		});

		expect(result.response.headers.get('Origin-Trial')).toBe(VALID_ORIGIN_TRIAL_TOKEN);
		expect(result.enabledDuringResolve).toBe(true);
	});

	it('does not enable the protocol when Mail OTP is disabled for the page usage', async () => {
		const result = await runAuthPageRequest({
			pathname: '/login',
			emailCodeUsage: { enabled: true, loginEnabled: false, signupEnabled: true },
			platformEnv: {
				EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKENS: JSON.stringify({
					'https://login.example.com': VALID_ORIGIN_TRIAL_TOKEN
				})
			}
		});

		expect(result.response.headers.get('Origin-Trial')).toBeNull();
		expect(result.enabledDuringResolve).toBe(false);
		expect(result.locals.emailVerificationProtocolEnabled).toBe(false);
	});

	it('does not use a map token or fallback token for the wrong origin', async () => {
		const result = await runAuthPageRequest({
			pathname: '/login',
			emailCodeUsage: { enabled: true, loginEnabled: true },
			platformEnv: {
				EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKENS: JSON.stringify({
					'https://other.example.com': VALID_ORIGIN_TRIAL_TOKEN
				}),
				EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKEN: VALID_ORIGIN_TRIAL_TOKEN
			}
		});

		expect(result.response.headers.get('Origin-Trial')).toBeNull();
		expect(result.enabledDuringResolve).toBe(false);
	});

	it('rejects an invalid origin trial token without writing a response header', async () => {
		const result = await runAuthPageRequest({
			pathname: '/signup',
			emailCodeUsage: { enabled: true, signupEnabled: true },
			platformEnv: {
				EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKENS: JSON.stringify({
					'https://login.example.com': `${VALID_ORIGIN_TRIAL_TOKEN}\r\nInjected: value`
				})
			}
		});

		expect(result.response.headers.get('Origin-Trial')).toBeNull();
		expect(result.enabledDuringResolve).toBe(false);
	});

	it('does not enable the protocol on unrelated paths', async () => {
		const result = await runAuthPageRequest({
			pathname: '/reauth',
			emailCodeUsage: { enabled: true, loginEnabled: true, signupEnabled: true },
			platformEnv: {
				EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKEN: VALID_ORIGIN_TRIAL_TOKEN
			}
		});

		expect(result.response.headers.get('Origin-Trial')).toBeNull();
		expect(result.enabledDuringResolve).toBe(false);
	});

	it('does not attach Origin-Trial to a non-document response', async () => {
		const result = await runAuthPageRequest({
			pathname: '/login',
			emailCodeUsage: { enabled: true, loginEnabled: true },
			platformEnv: {
				EMAIL_VERIFICATION_ORIGIN_TRIAL_TOKEN: VALID_ORIGIN_TRIAL_TOKEN
			},
			responseContentType: 'application/json'
		});

		expect(result.response.headers.get('Origin-Trial')).toBeNull();
		expect(result.enabledDuringResolve).toBe(true);
	});

	it('exposes the hook decision through root layout data', async () => {
		const { load } = await import('../routes/(main)/+layout.server');
		const data = await load({
			cookies: { get: () => undefined },
			route: { id: '/(main)/login' },
			locals: {
				emailVerificationProtocolEnabled: true,
				authenticationMethods: null
			}
		} as never);

		expect(data).toMatchObject({
			emailVerificationProtocolEnabled: true,
			authenticationMethods: null
		});
	});

	it('does not persist an OIDC transaction locale from root layout data', async () => {
		const { load } = await import('../routes/(main)/+layout.server');
		const setCookie = vi.fn();
		const data = await load({
			url: new URL('https://login.example.com/login?ui_locales=zh-Hant-TW%20en'),
			cookies: { get: () => undefined, set: setCookie },
			route: { id: '/(main)/login' },
			locals: {
				locale: 'zh-TW',
				emailVerificationProtocolEnabled: false,
				authenticationMethods: null
			}
		} as never);

		expect(data).toMatchObject({ preferredLanguage: 'zh-TW' });
		expect(setCookie).not.toHaveBeenCalled();
	});
});

describe('guest authentication methods client selection', () => {
	it.each([
		['/login?lang=ja', null, 'login-ui'],
		['/login?challenge_id=', null, null],
		['/login?challenge_id=valid', { valid: true, clientId: 'rp-client' }, 'rp-client'],
		['/login?challenge_id=expired', { valid: false, clientId: null }, null],
		['/login?saml_request_id=saml', null, null],
		['/signup', null, null]
	])('selects the correct client for %s', async (path, target, expected) => {
		const { resolveAuthenticationMethodsClientId } = await import('../hooks.server');
		expect(
			resolveAuthenticationMethodsClientId(
				new URL(path as string, 'https://login.example.com'),
				target as { valid: boolean; clientId: string | null } | null,
				'login-ui'
			)
		).toBe(expected);
	});
});

describe('environment banner noindex header', () => {
	async function run(
		environmentBanner: { noindex: boolean } | undefined,
		contentType = 'text/html; charset=utf-8'
	) {
		const { securityHeadersHandle } = await import('../hooks.server');
		const url = new URL('/login', 'https://login.example.com');
		const event = {
			request: new Request(url),
			url,
			locals: { authenticationMethods: { environmentBanner } } as never,
			platform: { env: {} }
		};
		return securityHeadersHandle({
			event: event as never,
			resolve: async () => new Response('x', { headers: { 'Content-Type': contentType } })
		});
	}

	it('sets X-Robots-Tag on an HTML response when the platform asks for noindex', async () => {
		const response = await run({ noindex: true });
		expect(response.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
	});

	it('does not set it when noindex is off or absent, or for a non-HTML response', async () => {
		expect((await run({ noindex: false })).headers.get('X-Robots-Tag')).toBeNull();
		expect((await run(undefined)).headers.get('X-Robots-Tag')).toBeNull();
		expect(
			(await run({ noindex: true }, 'application/json')).headers.get('X-Robots-Tag')
		).toBeNull();
	});
});

describe('referrer policy', () => {
	async function referrerPolicyOf(path: string) {
		const { securityHeadersHandle } = await import('../hooks.server');
		const url = new URL(path, 'https://login.example.com');
		const event = { request: new Request(url), url, locals: {} as never, platform: { env: {} } };
		const response = await securityHeadersHandle({
			event: event as never,
			resolve: async () => new Response('x', { headers: { 'Content-Type': 'text/html' } })
		});
		return response.headers.get('Referrer-Policy');
	}

	it('sends no referrer from the passkey enrolment page', async () => {
		expect(await referrerPolicyOf('/enroll/passkey')).toBe('no-referrer');
		expect(await referrerPolicyOf('/enroll')).toBe('no-referrer');
	});

	it('keeps the usual policy elsewhere, including paths that only start with the same letters', async () => {
		expect(await referrerPolicyOf('/login')).toBe('strict-origin-when-cross-origin');
		expect(await referrerPolicyOf('/enrollment')).toBe('strict-origin-when-cross-origin');
	});
});

describe('statement text framed on the consent step', () => {
	async function headersOf(path: string) {
		const { securityHeadersHandle } = await import('../hooks.server');
		const url = new URL(path, 'https://login.example.com');
		const event = { request: new Request(url), url, locals: {} as never, platform: { env: {} } };
		const response = await securityHeadersHandle({
			event: event as never,
			resolve: async () => new Response('x', { headers: { 'Content-Type': 'text/html' } })
		});
		return response.headers;
	}

	it('lets only this origin frame the statement text', async () => {
		const embed = await headersOf('/statements/terms/embed');
		expect(embed.get('X-Frame-Options')).toBe('SAMEORIGIN');
		expect(embed.get('Content-Security-Policy')).toContain("frame-ancestors 'self'");
		expect(embed.get('Content-Security-Policy')).not.toContain("frame-ancestors 'none'");
	});

	it('keeps every other page, the statement page itself included, out of frames', async () => {
		for (const path of ['/statements/terms', '/login', '/statements/terms/embed/x']) {
			const headers = await headersOf(path);
			expect(headers.get('X-Frame-Options'), path).toBe('DENY');
			expect(headers.get('Content-Security-Policy'), path).toContain("frame-ancestors 'none'");
		}
	});
});

describe('fetchPublicApiForPageRequest', () => {
	it('reads for the tenant chosen on the shared Login UI, without credentials', async () => {
		const { fetchPublicApiForPageRequest } = await import('../hooks.server');
		const seen: Request[] = [];
		const binding = {
			fetch: async (input: string, init: RequestInit) => {
				seen.push(new Request(input, init));
				return Response.json({ ok: true });
			}
		};
		const url = new URL(
			'https://login.example.com/statements/terms/embed?tenant_host=acme.example.com'
		);
		const event = {
			request: new Request(url, {
				headers: { cookie: 'session=secret', authorization: 'Bearer x' }
			}),
			url,
			locals: {},
			platform: { env: { AR_ROUTER: binding, PUBLIC_API_BASE_URL: 'https://api.example.com' } },
			getClientAddress: () => '203.0.113.1'
		};
		const answer = await fetchPublicApiForPageRequest(
			event as never,
			'/api/v1/consent-statements/terms'
		);
		expect(answer).toEqual({ status: 200, json: { ok: true } });
		expect(seen[0].headers.get('X-Authrim-Forwarded-Host')).toBe('acme.example.com');
		expect(seen[0].headers.get('cookie')).toBeNull();
		expect(seen[0].headers.get('authorization')).toBeNull();
		expect(await fetchPublicApiForPageRequest(event as never, '//evil.example/x')).toBeNull();
	});
});
