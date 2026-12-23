import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adminFetch } from './admin-request';
import { errorFromResponse, isUnexposedRouteError } from './api-error';
import { API_SURFACE_READ_TIMEOUT_MS, resetApiSurface } from './api-surface';
import { ADMIN_API_MAX_IN_FLIGHT, PLACE_HOLD_MS } from './request-schedule';
import { toast } from '#lib/ui/toast/toast.svelte.js';

const SURFACE = '/api/admin/me/api-surface';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json', ...headers }
	});

const listed = {
	surface: 'listed',
	exact: ['GET /api/admin/tenants'],
	patterns: [{ methods: ['GET', 'PATCH'], path: '^\\/api\\/admin\\/clients\\/[a-z0-9-]+$' }]
};

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Answers the surface read with `surface` and every other request with `answer`. */
function serve(surface: () => Response | Promise<Response>, answer: Fetch = async () => ok()) {
	const fetchMock = vi.fn<Fetch>(async (input, init) =>
		input === SURFACE ? surface() : answer(input, init)
	);
	vi.stubGlobal('fetch', fetchMock);
	return {
		mock: fetchMock,
		sent: () => fetchMock.mock.calls.map(([input]) => input)
	};
}

const ok = () => json(200, {});

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	toast.dismissAll();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe('adminFetch and the served routes', () => {
	beforeEach(() => resetApiSurface());

	it('sends what the list names, and reads the list once', async () => {
		const { sent } = serve(() => json(200, listed));
		await Promise.all([
			adminFetch('/api/admin/tenants'),
			adminFetch('/api/admin/tenants?limit=1'),
			adminFetch('/api/admin/clients/app-1', { method: 'patch' })
		]);
		await adminFetch('/api/admin/clients/app-1');
		expect(sent().filter((path) => path === SURFACE)).toHaveLength(1);
		expect(sent().filter((path) => path !== SURFACE)).toHaveLength(4);
	});

	it('stops waiting for a list that never arrives, and reads it again later', async () => {
		let hang = true;
		const { sent } = serve(() =>
			hang
				? new Promise<Response>((_, reject) => {
						// A fetch that only ends when it is aborted.
						const signal = vi.mocked(fetch).mock.lastCall?.[1]?.signal;
						signal?.addEventListener('abort', () => reject(new Error('aborted')));
					})
				: json(200, listed)
		);
		const first = adminFetch('/api/admin/flows');
		await vi.advanceTimersByTimeAsync(API_SURFACE_READ_TIMEOUT_MS);
		// Unanswered: the whole API is assumed, so the request goes out.
		expect((await first).status).toBe(200);
		hang = false;
		expect((await adminFetch('/api/admin/flows')).status).toBe(404);
		expect(sent().filter((path) => path === SURFACE)).toHaveLength(2);
	});

	it('answers an unserved route itself, as the server does', async () => {
		const { sent } = serve(() => json(200, listed));
		for (const [path, method] of [
			['/api/admin/flows', 'GET'],
			['/api/admin/tenants', 'POST'],
			['/api/admin/tenants/', 'GET'],
			['/api/admin/clients/app%2D1', 'GET']
		]) {
			const response = await adminFetch(path, { method });
			expect(response.status).toBe(404);
			const error = await errorFromResponse(response);
			expect(isUnexposedRouteError(error)).toBe(true);
		}
		expect(sent()).toEqual([SURFACE]);
	});

	it('sends the session and sign-in requests without reading the list', async () => {
		const paths = [
			'/api/admin/me/session',
			'/api/admin/logout',
			'/api/admin/auth/methods',
			'/api/admin/auth/passkey/verify',
			'/api/admin/setup-token/verify',
			'/api/admin/invitations/redeem'
		];
		const { sent } = serve(() => json(200, listed));
		for (const path of paths) await adminFetch(path);
		expect(sent()).toEqual(paths);
	});

	it.each([
		['is refused', () => json(403, { error: 'forbidden' })],
		['is not the expected shape', () => json(200, { surface: 'some' })],
		['fails', () => Promise.reject(new TypeError('offline'))]
	])('sends everything when the read %s, and reads again later', async (_, surface) => {
		const { sent } = serve(surface);
		expect((await adminFetch('/api/admin/flows')).status).toBe(200);
		expect((await adminFetch('/api/admin/flows')).status).toBe(200);
		expect(sent()).toEqual([SURFACE, '/api/admin/flows', SURFACE, '/api/admin/flows']);
	});

	it('takes a server without the list as serving everything', async () => {
		const { sent } = serve(() => json(404, { error: 'not_found' }));
		await adminFetch('/api/admin/flows');
		await adminFetch('/api/admin/flows');
		expect(sent()).toEqual([SURFACE, '/api/admin/flows', '/api/admin/flows']);
	});

	it('lets an aborted request stop waiting for the list', async () => {
		serve(() => new Promise<Response>(() => {}));
		const controller = new AbortController();
		const pending = adminFetch('/api/admin/flows', { signal: controller.signal });
		controller.abort();
		await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
	});
});

describe('adminFetch in turn', () => {
	/** Requests that stay unanswered until the test answers them. */
	function held() {
		const open: Array<{
			path: string;
			answer: (response: Response) => void;
			fail: (error: Error) => void;
		}> = [];
		const fetchMock = vi.fn(
			(path: string) => new Promise<Response>((answer, fail) => open.push({ path, answer, fail }))
		);
		vi.stubGlobal('fetch', fetchMock);
		return { open, mock: fetchMock };
	}
	const flush = () => vi.advanceTimersByTimeAsync(0);
	const paths = (count: number) =>
		Array.from({ length: count }, (_, index) => `/api/admin/x${index}`);

	it('keeps a few in flight and sends the rest in order', async () => {
		const { open, mock } = held();
		const all = paths(ADMIN_API_MAX_IN_FLIGHT + 2).map((path) => adminFetch(path));
		await flush();
		expect(mock).toHaveBeenCalledTimes(ADMIN_API_MAX_IN_FLIGHT);
		open[1].answer(ok());
		await flush();
		expect(mock).toHaveBeenCalledTimes(ADMIN_API_MAX_IN_FLIGHT + 1);
		// A failed request gives its place up too.
		open[0].fail(new TypeError('offline'));
		await expect(all[0]).rejects.toThrow('offline');
		await flush();
		expect(open.map((request) => request.path)).toEqual(paths(ADMIN_API_MAX_IN_FLIGHT + 2));
		for (const request of open.slice(2)) request.answer(ok());
		await Promise.all(all.slice(1));
	});

	it('drops an aborted request from the queue', async () => {
		const { open, mock } = held();
		const first = paths(ADMIN_API_MAX_IN_FLIGHT).map((path) => adminFetch(path));
		const controller = new AbortController();
		const queued = adminFetch('/api/admin/aborted', { signal: controller.signal });
		const next = adminFetch('/api/admin/next');
		await flush();
		controller.abort();
		await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
		open[0].answer(ok());
		await flush();
		expect(mock).toHaveBeenCalledTimes(ADMIN_API_MAX_IN_FLIGHT + 1);
		expect(open.at(-1)?.path).toBe('/api/admin/next');
		for (const request of open.slice(1)) request.answer(ok());
		await Promise.all([...first, next]);
	});
});

describe('adminFetch and requests without an answer', () => {
	it('lets later requests through once the silent ones have waited long enough', async () => {
		const mock = vi.fn<Fetch>((input) =>
			input === '/api/admin/late' ? Promise.resolve(ok()) : new Promise<Response>(() => {})
		);
		vi.stubGlobal('fetch', mock);
		for (let index = 0; index < ADMIN_API_MAX_IN_FLIGHT; index += 1)
			void adminFetch(`/api/admin/silent/${index}`);
		await vi.advanceTimersByTimeAsync(0);
		const late = adminFetch('/api/admin/late', { method: 'POST' });
		await vi.advanceTimersByTimeAsync(PLACE_HOLD_MS - 1);
		expect(mock).toHaveBeenCalledTimes(ADMIN_API_MAX_IN_FLIGHT);
		await vi.advanceTimersByTimeAsync(1);
		expect((await late).status).toBe(200);
	});
});

describe('adminFetch and a read turned away', () => {
	/** Answers in order, the last one from then on. */
	function answers(...responses: Array<() => Response>) {
		let count = 0;
		const fetchMock = vi.fn(async () => responses[Math.min(count++, responses.length - 1)]());
		vi.stubGlobal('fetch', fetchMock);
		return fetchMock;
	}
	const busy = (status = 503, headers: Record<string, string> = {}) => {
		return () => new Response('busy', { status, headers });
	};
	// The middle of the jitter range.
	beforeEach(() => vi.spyOn(Math, 'random').mockReturnValue(0.5));

	it.each([503, 429])('tries a GET answered %i again', async (status) => {
		const mock = answers(busy(status), ok);
		const pending = adminFetch('/api/admin/x');
		await vi.advanceTimersByTimeAsync(299);
		expect(mock).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect((await pending).status).toBe(200);
		expect(mock).toHaveBeenCalledTimes(2);
		expect(toast.items).toHaveLength(0);
	});

	it('sends a read marked once a single time', async () => {
		const mock = answers(busy(), ok);
		expect((await adminFetch('/api/admin/x', { once: true })).status).toBe(503);
		expect(mock).toHaveBeenCalledTimes(1);
	});

	it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('never sends a %s again', async (method) => {
		const mock = answers(busy(), ok);
		expect((await adminFetch('/api/admin/x', { method })).status).toBe(503);
		expect(mock).toHaveBeenCalledTimes(1);
	});

	it('gives up after three more tries and returns the last answer', async () => {
		const mock = answers(busy(), busy(), busy(), () => new Response('last', { status: 503 }));
		const pending = adminFetch('/api/admin/x');
		await vi.advanceTimersByTimeAsync(300 + 900 + 2000);
		expect(await (await pending).text()).toBe('last');
		expect(mock).toHaveBeenCalledTimes(4);
	});

	it.each([
		['2', 2000],
		['60', 5000]
	])('waits as long as Retry-After %s asks, up to 5 s', async (header, wait) => {
		const mock = answers(busy(429, { 'Retry-After': header }), ok);
		const pending = adminFetch('/api/admin/x');
		await vi.advanceTimersByTimeAsync(wait - 1);
		expect(mock).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		await pending;
		expect(mock).toHaveBeenCalledTimes(2);
	});

	it('holds no place while it waits, and stops when aborted', async () => {
		const mock = vi.fn(async (path: string) => (path.includes('busy') ? busy()() : ok()));
		vi.stubGlobal('fetch', mock);
		const controller = new AbortController();
		const refused = Array.from({ length: ADMIN_API_MAX_IN_FLIGHT }, () =>
			adminFetch('/api/admin/busy', { signal: controller.signal }).catch(
				(error: Error) => error.name
			)
		);
		await vi.advanceTimersByTimeAsync(0);
		expect((await adminFetch('/api/admin/x')).status).toBe(200);
		controller.abort();
		expect(await Promise.all(refused)).toEqual(refused.map(() => 'AbortError'));
		await vi.advanceTimersByTimeAsync(5000);
		expect(mock).toHaveBeenCalledTimes(ADMIN_API_MAX_IN_FLIGHT + 1);
	});

	it('leaves a write fence to its own wait', async () => {
		const fenced = () =>
			json(503, {
				error: 'temporarily_unavailable',
				extensions: {
					reason: 'tenant_placement_write_fence',
					retryable: true,
					retry_after_ms: 500
				}
			});
		const mock = answers(fenced, ok);
		const pending = adminFetch('/api/admin/x');
		await vi.advanceTimersByTimeAsync(499);
		expect(mock).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect((await pending).status).toBe(200);
		expect(mock).toHaveBeenCalledTimes(2);
	});
});
