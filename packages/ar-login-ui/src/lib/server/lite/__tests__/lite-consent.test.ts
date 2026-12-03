/**
 * The lite consent page (PR5c): the consent answer drawn, the decision built from it read again
 * (only the person's choices from the form), made once per form, and relayed: a GET relay, or a
 * POST relay (a denial with response_mode=form_post) whose CSP allows only its destination.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RequestEvent } from '@sveltejs/kit';
import { actions, load } from '../../../../routes/__lite/consent/+page.server';
import { isLiteTxnTransitionAllowed } from '@authrim/ar-lib-core/types/login-ui-lite-txn';
import {
	liteConsentAllow,
	liteConsentShown,
	readLiteConsent,
	readLiteConsentShown
} from '../consent';

type Handler = (body: Record<string, unknown>, init: RequestInit) => Response;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json', ...headers }
	});

/** An in-memory LiteTxnStore: one transaction, its versions and operations. */
function fakeStore() {
	const LEASE = 60_000;
	let txn = {
		id: 'txn-1',
		bound: {
			tenantId: 'default',
			publicOrigin: 'https://id.example',
			purpose: 'login',
			clientId: null as string | null,
			challengeId: null as string | null,
			returnTo: null,
			policyRevision: 'rev-1',
			sessionId: null,
			userId: null
		},
		state: 'open',
		version: 1,
		csrfToken: 'csrf-1',
		data: {
			flow: { interactionId: 'int-1', contractHash: 'hash-1', signature: 'sig-1' }
		} as Record<string, unknown>,
		createdAt: 0,
		expiresAt: Number.MAX_SAFE_INTEGER
	};
	const operations = new Map<
		string,
		{ status: 'running' | 'done'; attempt: number; startedAt: number; result?: unknown }
	>();
	const view = () => structuredClone(txn);
	const finished = () => txn.state === 'completed' || txn.state === 'abandoned';
	function move(m: { expectedVersion: number; to: string; patch?: Record<string, unknown> }) {
		if (finished()) return 'finished';
		if (m.expectedVersion !== txn.version) return 'version_mismatch';
		// As the store: only the moves LITE_TXN_TRANSITIONS allows.
		if (!isLiteTxnTransitionAllowed(txn.state as never, m.to as never)) {
			return 'invalid_transition';
		}
		const data = { ...txn.data };
		for (const [key, value] of Object.entries(m.patch ?? {})) {
			if (value === null) delete data[key];
			else data[key] = structuredClone(value);
		}
		txn = { ...txn, data, state: m.to, version: txn.version + 1 };
		return null;
	}
	const binding = {
		create: vi.fn(async () => ({ ok: true, txn: view(), reused: true })),
		get: vi.fn(async () => ({ ok: true, txn: view() })),
		transition: vi.fn(async (call: Record<string, unknown>) => {
			const refused = move(call as never);
			return refused ? { ok: false, reason: refused } : { ok: true, txn: view() };
		}),
		beginOperation: vi.fn(async (call: { operationId: string }) => {
			const existing = operations.get(call.operationId);
			if (existing && (existing.status === 'done' || Date.now() - existing.startedAt < LEASE)) {
				return existing.status === 'done'
					? { ok: true, status: 'done', result: existing.result }
					: { ok: true, status: 'running' };
			}
			if (finished()) return { ok: false, reason: 'finished' };
			const attempt = (existing?.attempt ?? 0) + 1;
			operations.set(call.operationId, { status: 'running', attempt, startedAt: Date.now() });
			return { ok: true, status: 'started', attempt };
		}),
		completeOperation: vi.fn(
			async (call: {
				operationId: string;
				attempt: number;
				result: unknown;
				transition?: Record<string, unknown>;
			}) => {
				const operation = operations.get(call.operationId);
				if (!operation) return { ok: false, reason: 'not_found' };
				// As the store: an attempt another took over, before a finished one is read back.
				if (operation.attempt !== call.attempt) return { ok: false, reason: 'superseded' };
				if (operation.status === 'done') return { ok: true, txn: view() };
				operations.set(call.operationId, { ...operation, status: 'done', result: call.result });
				if (!call.transition) return { ok: true, txn: view() };
				const refused = move(call.transition as never);
				return refused ? { ok: false, reason: refused } : { ok: true, txn: view() };
			}
		),
		issueStartGrant: vi.fn()
	};
	return {
		binding,
		operations,
		get txn() {
			return txn;
		},
		set(patch: Partial<typeof txn>) {
			txn = { ...txn, ...patch };
		}
	};
}

function event(init: { action?: string; form?: Record<string, string>; query?: string } = {}) {
	const search = init.query ?? '';
	const path = init.action
		? `/consent?${search}${search ? '&' : ''}/${init.action}`
		: `/consent${search ? `?${search}` : ''}`;
	const url = new URL(`https://id.example${path}`);
	const cookies = new Map<string, string>([
		['__Host-authrim_lite', 'b'.repeat(43)],
		...Object.entries(browserCookies)
	]);
	const body = init.form ? new URLSearchParams(init.form).toString() : undefined;
	return {
		url,
		request: new Request(url, {
			method: init.form ? 'POST' : 'GET',
			headers: body ? { 'content-type': 'application/x-www-form-urlencoded' } : {},
			body
		}),
		cookies: {
			get: (name: string) => cookies.get(name),
			set: vi.fn((name: string, value: string) => cookies.set(name, value))
		},
		locals: {
			locale: 'en',
			authenticationMethods: { methods: tenantMethods },
			edge: {
				source: 'router',
				originVerified: init.form ? true : null,
				clientIp: '203.0.113.1',
				publicOrigin: 'https://id.example'
			}
		},
		platform: {
			env: {
				AR_ROUTER: {
					fetch: vi.fn(async (target: string, requestInit: RequestInit) => {
						const parsed = new URL(target);
						const requestBody = requestInit.body
							? (JSON.parse(String(requestInit.body)) as Record<string, unknown>)
							: {};
						calls.push({
							path: parsed.pathname,
							body: requestBody,
							headers: new Headers(requestInit.headers)
						});
						const handler = routes[parsed.pathname];
						return handler ? handler(requestBody, requestInit) : json({ error: 'not_found' }, 404);
					})
				},
				LITE_TXN: store.binding
			}
		}
	} as unknown as RequestEvent;
}

let calls: Array<{ path: string; body: Record<string, unknown>; headers: Headers }>;
let routes: Record<string, Handler>;
let store: ReturnType<typeof fakeStore>;
let tenantMethods: Record<string, unknown>;
let browserCookies: Record<string, string>;

const CONSENT = {
	challenge_id: 'cc-1',
	client: { client_id: 'rp-1', client_name: 'Example App', is_trusted: false },
	scopes: [{ name: 'openid' }, { name: 'email' }],
	user: { id: 'u1', email: 'person@example.com' },
	roles: [],
	acting_as: null,
	features: { acting_as_enabled: false, show_roles: false },
	consent_management_enabled: true,
	consent_items: [
		{
			statement_id: 'tos',
			title: 'Terms',
			version_id: 'v1',
			content_hash: 'h1',
			is_required: true,
			enforcement: 'block',
			checkbox_mode: 'required'
		},
		{
			statement_id: 'news',
			title: 'News',
			version_id: 'v2',
			content_hash: null,
			is_required: false,
			enforcement: 'none',
			checkbox_mode: 'optional'
		}
	]
};

let OP = 'o'.repeat(22);
/** Draws the page; its form's nonce is the one the posts below carry. */
const view = async () => {
	const page = await (load as unknown as (e: RequestEvent) => Promise<Record<string, unknown>>)(
		event({ query: 'challenge_id=cc-1' })
	);
	if (typeof page.op === 'string') OP = page.op;
	return page;
};
const post = (action: string, form: Record<string, string> = {}) => {
	const ev = event({
		action,
		form: { txn: 'txn-1', csrf: 'csrf-1', op: OP, ...form },
		query: 'challenge_id=cc-1'
	});
	return {
		ev,
		answer: (actions as Record<string, (e: RequestEvent) => Promise<unknown>>)[action](ev)
	};
};
/** The decisions sent (the consent answer is read with a GET, which has no body). */
const consentPosts = () =>
	calls.filter((call) => call.path === '/auth/consent' && 'challenge_id' in call.body);

beforeEach(() => {
	OP = 'o'.repeat(22);
	calls = [];
	store = fakeStore();
	store.set({ bound: { ...store.txn.bound, challengeId: 'cc-1' } });
	tenantMethods = {};
	browserCookies = { authrim_session: 's1' };
	routes = {
		'/auth/consent': (_body, init) =>
			init.method === 'POST'
				? json(
						{ redirect_url: 'https://id.example/authorize?_consent_confirmation_challenge=x' },
						200,
						{
							'Set-Cookie':
								'authrim_consent_confirmation=b1; Path=/authorize; HttpOnly; SameSite=Lax; Secure; Max-Age=120'
						}
					)
				: json(CONSENT)
	};
});

describe('readLiteConsent', () => {
	it('keeps only what the page draws, checked', () => {
		const view = readLiteConsent({
			...CONSENT,
			client: { ...CONSENT.client, client_uri: 'javascript:alert(1)', policy_uri: 'https://rp/p' }
		});
		expect(view).toMatchObject({
			challengeId: 'cc-1',
			clientName: 'Example App',
			entityId: null,
			clientUri: null,
			policyUri: 'https://rp/p',
			scopes: ['openid', 'email']
		});
		expect(view?.items.map((item) => [item.statementId, item.blocks])).toEqual([
			['tos', true],
			['news', false]
		]);
	});

	it('draws no more items than a decision form can post (the form reader takes 32 fields)', () => {
		const items = (n: number) =>
			Array.from({ length: n }, (_, i) => ({ ...CONSENT.consent_items[1], statement_id: `s${i}` }));
		expect(readLiteConsent({ ...CONSENT, consent_items: items(25) })?.items).toHaveLength(25);
		expect(readLiteConsent({ ...CONSENT, consent_items: items(26) })).toBeNull();
	});

	it('draws every scope Allow grants, or nothing (none left out unsaid)', () => {
		const scopes = (n: number, name = (i: number) => `scope.${i}`) =>
			Array.from({ length: n }, (_, i) => ({ name: name(i) }));
		expect(readLiteConsent({ ...CONSENT, scopes: scopes(26) })?.scopes).toHaveLength(26);
		expect(readLiteConsent({ ...CONSENT, scopes: scopes(101) })).toBeNull();
		expect(
			readLiteConsent({ ...CONSENT, scopes: scopes(1, () => 's'.repeat(256)) })?.scopes
		).toHaveLength(1);
		expect(readLiteConsent({ ...CONSENT, scopes: scopes(1, () => 's'.repeat(257)) })).toBeNull();
	});

	it("draws an item's texts in full, or not the consent at all", () => {
		const long = 'x'.repeat(4001);
		for (const key of ['description', 'processing_purpose', 'withdrawal_impact']) {
			expect(
				readLiteConsent({
					...CONSENT,
					consent_items: [{ ...CONSENT.consent_items[0], [key]: long }]
				})
			).toBeNull();
		}
	});

	it('draws document links in full, or not the consent', () => {
		expect(
			readLiteConsent({
				...CONSENT,
				consent_items: [
					{ ...CONSENT.consent_items[0], document_url: `https://d.example/${'a'.repeat(2049)}` }
				]
			})
		).toBeNull();
		expect(
			readLiteConsent({
				...CONSENT,
				consent_items: [{ ...CONSENT.consent_items[0], document_url: 'http://d.example/terms' }]
			})
		).toBeNull();
	});

	it('refuses an answer it cannot draw', () => {
		expect(readLiteConsent({ ...CONSENT, user: {} })).toBeNull();
		expect(readLiteConsent({ ...CONSENT, consent_items: [{ statement_id: 'x' }] })).toBeNull();
	});
});

const RELEASE = {
	items: [
		{ name: 'email', required: true, value: 'person@example.com' },
		{ name: 'phone_number', required: false, previously_approved: true, value: '+81 90 0000 0000' },
		{ name: 'birthdate', required: false, value: '1815-12-10' },
		{ name: 'address', required: false, value: { locality: 'Tokyo', country: 'JP' } }
	],
	show_values: true,
	presentation_key: 'pk-1',
	purpose: {
		statement_id: 'p1',
		version: '1',
		title: 'Account notices',
		description: 'Used to send account notices.',
		document_url: 'https://example.com/purpose',
		inline_content: '<b>x</b>'
	}
};
const WITH_RELEASE = { ...CONSENT, information_release: RELEASE };

describe('the information release of the lite consent', () => {
	it('counts the earlier answers carried over, and refuses a count it cannot read', () => {
		expect(readLiteConsent(WITH_RELEASE)?.release?.carriedOver).toBe(0);
		const withCarried = (carried_over: unknown) =>
			readLiteConsent({ ...CONSENT, information_release: { ...RELEASE, carried_over } });
		expect(withCarried({ approved: 3, declined: 1 })?.release?.carriedOver).toBe(4);
		expect(withCarried({ approved: -1, declined: 0 })).toBeNull();
		expect(withCarried('many')).toBeNull();
	});

	it('is read as plain text, optional items starting checked', () => {
		const read = readLiteConsent(WITH_RELEASE)!;
		expect(read.release?.presentationKey).toBe('pk-1');
		expect(read.release?.items).toEqual([
			{ name: 'email', required: true, defaultChecked: true, valueText: 'person@example.com' },
			{
				name: 'phone_number',
				required: false,
				defaultChecked: true,
				valueText: '+81 90 0000 0000'
			},
			{ name: 'birthdate', required: false, defaultChecked: true, valueText: '1815-12-10' },
			{
				name: 'address',
				required: false,
				defaultChecked: true,
				valueText: 'locality: Tokyo; country: JP'
			}
		]);
		expect(read.release?.purpose).toEqual({
			title: 'Account notices',
			description: 'Used to send account notices.',
			descriptionHtml: 'Used to send account notices.',
			documentUrl: 'https://example.com/purpose',
			inlineContent: '<b>x</b>'
		});
	});

	it('keeps values out of the page when the app does not show them', () => {
		const read = readLiteConsent({
			...CONSENT,
			information_release: { ...RELEASE, show_values: false }
		})!;
		expect(read.release?.items.every((item) => item.valueText === null)).toBe(true);
	});

	it('is absent when the answer has none', () => {
		expect(readLiteConsent(CONSENT)?.release).toBeNull();
	});

	it('is not drawn at all when it cannot be drawn in full', () => {
		const bad = (release: unknown) => readLiteConsent({ ...CONSENT, information_release: release });
		expect(bad({ ...RELEASE, presentation_key: '' })).toBeNull();
		expect(bad({ ...RELEASE, items: [{ name: 'email' }, { name: 'email' }] })).toBeNull();
		expect(
			bad({ ...RELEASE, purpose: { ...RELEASE.purpose, document_url: 'http://example.com/p' } })
		).toBeNull();
		// More checkboxes than the decision form can post.
		const many = Array.from({ length: 30 }, (_, i) => ({ name: `c${i}`, required: false }));
		expect(bad({ ...RELEASE, items: many })).toBeNull();
	});

	it('sends the optional items kept checked and the key, only for what was shown', () => {
		const shown = liteConsentShown(readLiteConsent(WITH_RELEASE)!, 'op-1');
		const allowed = liteConsentAllow(
			shown,
			new Map([
				['item:tos', 'granted'],
				['release:phone_number', 'granted'],
				['release:address', 'granted'],
				// A required item, and a claim never shown, are not taken from the form.
				['release:email', 'granted'],
				['release:ssn', 'granted']
			])
		);
		expect(allowed.ok && allowed.body).toMatchObject({
			release_selected: ['phone_number', 'address'],
			release_presentation_key: 'pk-1'
		});
		const none = liteConsentAllow(shown, new Map([['item:tos', 'granted']]));
		expect(none.ok && none.body.release_selected).toEqual([]);
	});

	it('sends nothing about information when none was shown', () => {
		const shown = liteConsentShown(readLiteConsent(CONSENT)!, 'op-1');
		const allowed = liteConsentAllow(shown, new Map([['item:tos', 'granted']]));
		expect(allowed.ok && 'release_selected' in allowed.body).toBe(false);
		expect(allowed.ok && 'release_presentation_key' in allowed.body).toBe(false);
	});

	it('survives the transaction, and a damaged copy is not used', () => {
		const shown = liteConsentShown(readLiteConsent(WITH_RELEASE)!, 'op-1');
		const kept = readLiteConsentShown({ consent: structuredClone(shown) }, 'cc-1', 'op-1');
		expect(kept?.release).toEqual(shown.release);
		const damaged = { ...structuredClone(shown), release: { key: 1, items: [] } };
		expect(readLiteConsentShown({ consent: damaged }, 'cc-1', 'op-1')).toBeNull();
	});

	it('draws the page and posts the choices through to ar-auth', async () => {
		routes['/auth/consent'] = (_body, init) =>
			init.method === 'POST'
				? json({ redirect_url: 'https://id.example/authorize?x=1' })
				: json(WITH_RELEASE);
		const page = (await view()) as {
			consent: {
				release: { required: Array<{ label: string }>; optional: Array<{ label: string }> };
			};
			text: { releaseTitle: string };
		};
		expect(page.text.releaseTitle).toBe('Information shared with Example App');
		expect(page.consent.release.required.map((item) => item.label)).toEqual(['Email address']);
		expect(page.consent.release.optional.map((item) => item.label)).toEqual([
			'Phone number',
			'Date of birth',
			'Postal address'
		]);
		await expect(
			post('allow', { 'item:tos': 'granted', 'release:birthdate': 'granted' }).answer
		).resolves.toEqual({ decided: true });
		expect(consentPosts()[0].body).toMatchObject({
			release_selected: ['birthdate'],
			release_presentation_key: 'pk-1'
		});
	});

	it('gives the form back the optional items as the person set them when the post must be sent again', async () => {
		routes['/auth/consent'] = (_body, init) => {
			if (init.method !== 'POST') return json(WITH_RELEASE);
			throw new Error('ar-auth is down');
		};
		await view();
		// Phone number and address unticked, date of birth left ticked.
		await expect(
			post('allow', { 'item:tos': 'granted', 'release:birthdate': 'granted' }).answer
		).resolves.toMatchObject({ status: 503, data: { error: 'retry', released: ['birthdate'] } });
	});

	it('gives the form back an empty selection when every optional item was unticked', async () => {
		routes['/auth/consent'] = (_body, init) => {
			if (init.method !== 'POST') return json(WITH_RELEASE);
			throw new Error('ar-auth is down');
		};
		await view();
		await expect(post('allow', { 'item:tos': 'granted' }).answer).resolves.toMatchObject({
			status: 503,
			data: { error: 'retry', released: [] }
		});
	});

	it('draws the page again when ar-auth says what the app would be given changed', async () => {
		routes['/auth/consent'] = (_body, init) =>
			init.method === 'POST'
				? json({ error: 'document_changed', error_details: { refresh_consent: true } }, 409)
				: json(WITH_RELEASE);
		await view();
		await expect(post('allow', { 'item:tos': 'granted' }).answer).rejects.toMatchObject({
			status: 303,
			location: '/consent?challenge_id=cc-1'
		});
	});
});

describe('liteConsentAllow', () => {
	const view = liteConsentShown(readLiteConsent(CONSENT)!, 'op-1');

	it('refuses an Allow without a required item the person must accept', () => {
		expect(liteConsentAllow(view, new Map())).toEqual({ ok: false, reason: 'blocked' });
	});

	it('builds the SPA submission from the answer, taking only the choices from the form', () => {
		const allowed = liteConsentAllow(
			view,
			new Map([
				['item:tos', 'granted'],
				['item:unknown', 'granted']
			])
		);
		expect(allowed).toEqual({
			ok: true,
			body: {
				challenge_id: 'cc-1',
				approved: true,
				consent_item_versions: {
					tos: { version_id: 'v1', content_hash: 'h1' },
					news: { version_id: 'v2', content_hash: null }
				},
				consent_item_decisions: { tos: 'granted', news: 'denied' }
			}
		});
		// A submission never carries an organization, whatever the form says.
		const other = liteConsentAllow(
			view,
			new Map([
				['item:tos', 'granted'],
				['org', 'org-evil']
			])
		);
		expect(other.ok && 'selected_org_id' in other.body).toBe(false);
	});
});

describe('the lite consent page', () => {
	it('draws the consent for its challenge, in a transaction of its own', async () => {
		const page = await view();
		expect(page).toMatchObject({
			page: 'consent',
			txnId: 'txn-1',
			csrfToken: 'csrf-1',
			consent: {
				clientName: 'Example App',
				scopes: ['Verify your identity', 'View your email address']
			}
		});
		expect(store.binding.create).toHaveBeenCalledWith(
			expect.objectContaining({ purpose: 'login', challengeId: 'cc-1' })
		);
	});

	it('allows once: posts the decision, passes its cookie on, relays to the continuation', async () => {
		await view();
		const { ev, answer } = post('allow', { 'item:tos': 'granted' });
		await expect(answer).resolves.toEqual({ decided: true });
		expect(consentPosts()).toHaveLength(1);
		expect(consentPosts()[0].headers.get('X-Authrim-Relay')).toBe('structured');
		expect(consentPosts()[0].headers.get('Origin')).toBe('https://id.example');
		expect((ev.locals as { liteRelay?: { url: string } }).liteRelay?.url).toBe(
			'https://id.example/authorize?_consent_confirmation_challenge=x'
		);
		expect(ev.cookies.set).toHaveBeenCalledWith(
			'authrim_consent_confirmation',
			'b1',
			expect.objectContaining({ path: '/authorize' })
		);
		expect(store.txn.state).toBe('completed');
		// The same form posted again (its answer lost) relays to the same place with the same
		// cookie, sending nothing; another form finds the consent decided.
		const again = post('allow', { 'item:tos': 'granted' });
		await expect(again.answer).resolves.toEqual({ decided: true });
		expect(consentPosts()).toHaveLength(1);
		expect(again.ev.cookies.set).toHaveBeenCalledWith(
			'authrim_consent_confirmation',
			'b1',
			expect.objectContaining({ path: '/authorize' })
		);
		await expect(
			post('allow', { 'item:tos': 'granted', op: 'p'.repeat(22) }).answer
		).resolves.toMatchObject({ status: 410 });
	});

	it('draws a scope named like an object property as its name', async () => {
		routes['/auth/consent'] = () => json({ ...CONSENT, scopes: [{ name: 'constructor' }] });
		const page = await view();
		expect((page.consent as { scopes: unknown[] }).scopes).toEqual(['constructor']);
	});

	it('does not send again from an attempt after a lapsed one (its outcome may be lost)', async () => {
		await view();
		store.operations.set(`consent:${OP}`, { status: 'running', attempt: 1, startedAt: 0 });
		await expect(post('allow', { 'item:tos': 'granted' }).answer).resolves.toMatchObject({
			status: 410
		});
		expect(consentPosts()).toHaveLength(0);
	});

	it('lets only the form a view drew decide (another tab drew the page again since)', async () => {
		await view();
		const first = OP;
		await view();
		await expect(post('allow', { 'item:tos': 'granted', op: first }).answer).resolves.toMatchObject(
			{ status: 409, data: { error: 'expired' } }
		);
		expect(consentPosts()).toHaveLength(0);
	});

	it('records the decision over a view another tab made while it was sent', async () => {
		await view();
		const decision = routes['/auth/consent'];
		routes['/auth/consent'] = (body, init) => {
			if (init.method === 'POST') store.set({ version: store.txn.version + 1 });
			return decision(body, init);
		};
		await expect(post('allow', { 'item:tos': 'granted' }).answer).resolves.toEqual({
			decided: true
		});
		expect(store.txn.state).toBe('completed');
		expect(store.txn.data.consentDone).toMatchObject({ op: OP });
		// Its answer lost, the same form relays again.
		await expect(post('allow', { 'item:tos': 'granted' }).answer).resolves.toEqual({
			decided: true
		});
		expect(consentPosts()).toHaveLength(1);
	});

	it('sends the versions the page showed, not a document updated since', async () => {
		await view();
		routes['/auth/consent'] = (_body, init) =>
			init.method === 'POST'
				? json({ redirect_url: 'https://id.example/authorize?x=1' })
				: json({
						...CONSENT,
						consent_items: [
							{ ...CONSENT.consent_items[0], version_id: 'v9' },
							CONSENT.consent_items[1]
						]
					});
		await post('allow', { 'item:tos': 'granted' }).answer;
		expect(consentPosts()[0].body).toMatchObject({
			consent_item_versions: { tos: { version_id: 'v1', content_hash: 'h1' } }
		});
	});

	it('sends nothing for an Allow without the required item', async () => {
		await view();
		await expect(post('allow').answer).resolves.toMatchObject({
			status: 400,
			data: { error: 'blocked' }
		});
		expect(consentPosts()).toHaveLength(0);
	});

	it('relays a denial with response_mode=form_post as a POST, its CSP allowing only that origin', async () => {
		await view();
		routes['/auth/consent'] = (_body, init) =>
			init.method === 'POST'
				? json({
						form_post: {
							action: 'https://rp.example/cb',
							fields: [
								['error', 'access_denied'],
								['state', 's']
							]
						}
					})
				: json(CONSENT);
		const { ev, answer } = post('deny');
		await expect(answer).resolves.toEqual({ decided: true });
		expect(consentPosts()[0].body).toEqual({ challenge_id: 'cc-1', approved: false });
		const locals = ev.locals as {
			liteRelayPost?: { action: string; fields: unknown };
			liteCsp?: { formAction?: string; scriptHashes?: string[] };
		};
		expect(locals.liteRelayPost).toMatchObject({
			action: 'https://rp.example/cb',
			fields: [
				['error', 'access_denied'],
				['state', 's']
			]
		});
		expect(locals.liteCsp?.formAction).toBe('https://rp.example');
		expect(locals.liteCsp?.scriptHashes).toHaveLength(1);
	});

	it('sends one form at a time: another form neither sends beside it nor undoes it', async () => {
		await view();
		const first = OP;
		const decision = routes['/auth/consent'];
		let posts = 0;
		routes['/auth/consent'] = (body, init) => {
			if (init.method !== 'POST') return decision(body, init);
			posts += 1;
			return decision(body, init);
		};
		// The first form's mark is on the transaction while it sends.
		store.set({ data: { ...store.txn.data, consentSending: first } });
		await view();
		await expect(post('allow', { 'item:tos': 'granted' }).answer).resolves.toMatchObject({
			status: 409,
			data: { error: 'retry' }
		});
		expect(posts).toBe(0);
		expect(store.txn.state).toBe('pending');
		expect(store.txn.data.consentSending).toBe(first);
	});

	it('gives up the transaction of a challenge it drew once the challenge expired', async () => {
		await view();
		routes['/auth/consent'] = () => json({ error: 'invalid_request' }, 400);
		await expect(view()).resolves.toMatchObject({ page: 'error' });
		expect(store.txn.state).toBe('abandoned');
	});

	it("leaves an expired challenge's transaction alone while a decision of it is sent", async () => {
		await view();
		store.set({ data: { ...store.txn.data, consentSending: 'other-form' } });
		routes['/auth/consent'] = () => json({ error: 'invalid_request' }, 400);
		await view();
		expect(store.txn.state).toBe('pending');
	});

	it('sends nothing for a form another view replaced between its check and its mark', async () => {
		await view();
		const first = OP;
		// The mark's first try meets a view another tab drew meanwhile (its own form).
		const transition = store.binding.transition.getMockImplementation()!;
		store.binding.transition.mockImplementationOnce(async (call: Record<string, unknown>) => {
			store.set({
				data: {
					...store.txn.data,
					consent: { ...(store.txn.data.consent as object), op: 'other' }
				},
				version: store.txn.version + 1
			});
			return transition(call);
		});
		await expect(post('allow', { 'item:tos': 'granted', op: first }).answer).resolves.toMatchObject(
			{ status: 409 }
		);
		expect(consentPosts()).toHaveLength(0);
	});

	it('takes its mark off after a failure, also when a view moved the transaction meanwhile', async () => {
		await view();
		const decision = routes['/auth/consent'];
		routes['/auth/consent'] = (body, init) => {
			if (init.method !== 'POST') return decision(body, init);
			return json({ error: 'temporarily_unavailable' }, 503);
		};
		const transition = store.binding.transition.getMockImplementation()!;
		let calls = 0;
		store.binding.transition.mockImplementation(async (call: Record<string, unknown>) => {
			calls += 1;
			// The mark goes on (1); a view moves the version just before it comes off (2).
			if (calls === 2) store.set({ version: store.txn.version + 1 });
			return transition(call);
		});
		await expect(post('allow', { 'item:tos': 'granted' }).answer).resolves.toMatchObject({
			status: 503
		});
		expect(store.txn.data.consentSending).toBeUndefined();
	});

	it('gives the transaction up after changed documents, also when a view moved it meanwhile', async () => {
		await view();
		routes['/auth/consent'] = (_body, init) =>
			init.method === 'POST'
				? json({ error: 'document_changed', error_details: { consent_challenge_id: 'cc-2' } }, 409)
				: json(CONSENT);
		const transition = store.binding.transition.getMockImplementation()!;
		let calls = 0;
		store.binding.transition.mockImplementation(async (call: Record<string, unknown>) => {
			calls += 1;
			// The mark goes on (1); a view moves the version just before the transaction is given up (2).
			if (calls === 2) store.set({ version: store.txn.version + 1 });
			return transition(call);
		});
		await expect(post('allow', { 'item:tos': 'granted' }).answer).rejects.toMatchObject({
			status: 303
		});
		expect(store.txn.state).toBe('abandoned');
	});

	it('makes no transaction for a challenge ar-auth does not know (nothing to give up)', async () => {
		routes['/auth/consent'] = () => json({ error: 'invalid_request' }, 500);
		await expect(view()).resolves.toMatchObject({ page: 'error' });
		expect(store.binding.create).not.toHaveBeenCalled();
	});

	it("gives the old challenge's transaction up when documents changed under a new one", async () => {
		await view();
		routes['/auth/consent'] = (_body, init) =>
			init.method === 'POST'
				? json({ error: 'document_changed', error_details: { consent_challenge_id: 'cc-2' } }, 409)
				: json(CONSENT);
		await expect(post('allow', { 'item:tos': 'granted' }).answer).rejects.toMatchObject({
			status: 303
		});
		expect(store.txn.state).toBe('abandoned');
	});

	it('draws the page again for changed documents (a new challenge)', async () => {
		await view();
		routes['/auth/consent'] = (_body, init) =>
			init.method === 'POST'
				? json({ error: 'document_changed', error_details: { consent_challenge_id: 'cc-2' } }, 409)
				: json(CONSENT);
		await expect(post('allow', { 'item:tos': 'granted' }).answer).rejects.toMatchObject({
			status: 303,
			location: '/consent?challenge_id=cc-2'
		});
	});

	it('refuses a post for another challenge than its transaction is for', async () => {
		await view();
		const ev = event({
			action: 'allow',
			form: { txn: 'txn-1', csrf: 'csrf-1', op: OP, 'item:tos': 'granted' },
			query: 'challenge_id=cc-other'
		});
		await expect(
			(actions as Record<string, (e: RequestEvent) => Promise<unknown>>).allow(ev)
		).resolves.toMatchObject({ status: 409 });
		expect(consentPosts()).toHaveLength(0);
	});

	it('refuses a post with another token', async () => {
		await view();
		await expect(
			post('allow', { csrf: 'csrf-x', 'item:tos': 'granted' }).answer
		).resolves.toMatchObject({
			status: 403
		});
		expect(consentPosts()).toHaveLength(0);
	});
});

describe('the lite consent of a SAML service provider', () => {
	const KEY_NAMEID = '["nameid","urn:oasis:names:tc:SAML:2.0:nameid-format:persistent"]';
	const KEY_MAIL = `["attribute","urn:oid:0.9.2342.19200300.100.1.3",${JSON.stringify(
		'urn:oasis:names:tc:SAML:2.0:attrname-format:uri'
	)}]`;
	const SAML = {
		...CONSENT,
		protocol: 'saml',
		scopes: [],
		information_release: {
			items: [
				{ name: KEY_NAMEID, kind: 'nameid', label: 'urn:x', required: true, deferred: true },
				{ name: KEY_MAIL, kind: 'attribute', label: 'Email', required: false, value: 'a@b.edu' }
			],
			show_values: true,
			presentation_key: 'pk-saml'
		}
	};

	it('is read with its item keys and labels, and without scopes', () => {
		const read = readLiteConsent(SAML)!;
		expect(read.scopes).toEqual([]);
		expect(read.release?.items).toEqual([
			{
				name: KEY_NAMEID,
				kind: 'nameid',
				label: 'urn:x',
				required: true,
				defaultChecked: true,
				valueText: null
			},
			{
				name: KEY_MAIL,
				kind: 'attribute',
				label: 'Email',
				required: false,
				defaultChecked: true,
				valueText: 'a@b.edu'
			}
		]);
	});

	it('is not drawn when a SAML item has no label', () => {
		const items = [{ name: KEY_MAIL, kind: 'attribute', required: true }];
		expect(
			readLiteConsent({ ...SAML, information_release: { ...SAML.information_release, items } })
		).toBeNull();
	});
});
