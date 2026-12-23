import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adminFetch } from './admin-request';
import { releasePause } from './release-pause.svelte';
import { noteUnavailableAnswer, retryAfterSeconds } from './request-notices';
import { i18n } from '#lib/i18n/i18n.svelte.js';
import { DEFAULT_DURATION, MAX_VISIBLE_TOASTS, toast } from '#lib/ui/toast/toast.svelte.js';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json', ...headers }
	});
const limited = (retryAfter?: string) =>
	new Response(null, { status: 429, headers: retryAfter ? { 'Retry-After': retryAfter } : {} });
const messages = () => toast.items.map((item) => item.message);

beforeEach(() => {
	vi.useFakeTimers();
	i18n.set('en');
});
afterEach(() => {
	toast.dismissAll();
	releasePause.clear();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe('retryAfterSeconds', () => {
	it('reads a delay in seconds, zero included, and ignores a date or nonsense', () => {
		expect(retryAfterSeconds(limited('5'))).toBe(5);
		expect(retryAfterSeconds(limited(' 42 '))).toBe(42);
		expect(retryAfterSeconds(limited('0'))).toBe(0);
		expect(retryAfterSeconds(limited('1000000'))).toBe(1_000_000);
		expect(retryAfterSeconds(limited('Wed, 21 Oct 2026 07:28:00 GMT'))).toBeNull();
		expect(retryAfterSeconds(limited('-1'))).toBeNull();
		expect(retryAfterSeconds(limited('99999999999999999'))).toBeNull();
		expect(retryAfterSeconds(limited())).toBeNull();
	});
});

describe('noteUnavailableAnswer', () => {
	it('warns once about a request limit, with the wait when the API names one', () => {
		noteUnavailableAnswer(limited('7'), 'rate_limit_exceeded');
		noteUnavailableAnswer(limited('7'), 'rate_limit_exceeded');
		expect(toast.items.map((item) => [item.tone, item.message])).toEqual([
			['warning', 'Too many requests. Wait about 7 seconds, then try again.']
		]);
	});

	it('calls a wait of one second or none "a moment"', () => {
		noteUnavailableAnswer(new Response('slow down', { status: 429 }), '');
		expect(messages()).toEqual(['Too many requests. Wait a moment, then try again.']);
		toast.dismissAll();
		noteUnavailableAnswer(limited('1'), '');
		expect(messages()).toEqual(['Too many requests. Wait a moment, then try again.']);
	});

	it('replaces the toast on screen only when a later answer names a longer wait', () => {
		noteUnavailableAnswer(limited('7'), '');
		const first = toast.items[0].id;
		// The same limit, answered a few ms later: the same wait, so the same toast stays.
		vi.advanceTimersByTime(50);
		noteUnavailableAnswer(limited('7'), '');
		expect(toast.items.map((item) => item.id)).toEqual([first]);
		vi.advanceTimersByTime(50);
		noteUnavailableAnswer(limited('60'), '');
		expect(toast.items.map((item) => item.id)).not.toEqual([first]);
		expect(messages()).toEqual(['Too many requests. Wait about 60 seconds, then try again.']);
		noteUnavailableAnswer(limited('5'), '');
		noteUnavailableAnswer(limited(), '');
		expect(messages()).toEqual(['Too many requests. Wait about 60 seconds, then try again.']);
	});

	it('says the service is unavailable for a 503, but not for a release pause (the banner does)', () => {
		noteUnavailableAnswer(
			json(503, { error: 'CONTROL_PLANE_RELEASE_ROLLOUT_UNAVAILABLE' }),
			'CONTROL_PLANE_RELEASE_ROLLOUT_UNAVAILABLE'
		);
		expect(toast.items).toHaveLength(0);
		noteUnavailableAnswer(new Response('busy', { status: 503 }), '');
		noteUnavailableAnswer(new Response('busy', { status: 503 }), '');
		expect(toast.items.map((item) => [item.tone, item.message])).toEqual([
			['error', 'The server is temporarily unavailable. Wait a moment, then try again.']
		]);
	});

	it('shows the same notice once while it is on screen, and again once it has gone', () => {
		noteUnavailableAnswer(limited(), '');
		vi.advanceTimersByTime(DEFAULT_DURATION.warning - 1);
		noteUnavailableAnswer(limited(), '');
		expect(toast.items).toHaveLength(1);
		vi.advanceTimersByTime(1);
		expect(toast.items).toHaveLength(0);
		noteUnavailableAnswer(limited(), '');
		expect(toast.items).toHaveLength(1);
	});

	it('shows the notice again at once when the admin closed it by hand', () => {
		noteUnavailableAnswer(limited(), '');
		toast.dismiss(toast.items[0].id);
		noteUnavailableAnswer(limited(), '');
		expect(toast.items).toHaveLength(1);
	});

	it('does not stack the notice while the admin holds it open', () => {
		noteUnavailableAnswer(limited(), '');
		toast.pause();
		vi.advanceTimersByTime(DEFAULT_DURATION.warning * 3);
		noteUnavailableAnswer(limited(), '');
		expect(toast.items).toHaveLength(1);
		toast.resume();
	});

	it('shows the notice again once other toasts pushed it out', () => {
		noteUnavailableAnswer(limited(), '');
		for (let i = 0; i < MAX_VISIBLE_TOASTS; i++) toast.info(`other ${i}`);
		expect(toast.items.map((item) => item.tone)).not.toContain('warning');
		noteUnavailableAnswer(limited(), '');
		expect(toast.items.map((item) => item.tone)).toContain('warning');
	});

	it('says nothing for any other answer', () => {
		for (const status of [200, 400, 403, 404, 409, 500]) {
			noteUnavailableAnswer(json(status, { error: 'x' }), 'x');
		}
		expect(toast.items).toHaveLength(0);
	});
});

describe('adminFetch', () => {
	it('shows the notice for a 429 and still hands the answer to the caller', async () => {
		// A refused read is tried again; `Retry-After: 0` keeps those tries from waiting.
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => json(429, { error: 'rate_limit_exceeded' }, { 'Retry-After': '0' }))
		);
		const pending = adminFetch('/api/admin/identity-mapping/sets');
		await vi.advanceTimersByTimeAsync(10);
		const response = await pending;
		expect(response.status).toBe(429);
		expect(await response.json()).toEqual({ error: 'rate_limit_exceeded' });
		expect(toast.items.map((item) => item.tone)).toEqual(['warning']);
	});

	it('turns the banner on for a release-pause 503 and shows no toast for it', async () => {
		vi.stubGlobal(
			'fetch',
			vi
				.fn()
				.mockResolvedValueOnce(json(503, { error: 'CONTROL_PLANE_RELEASE_ROLLOUT_UNAVAILABLE' }))
		);
		await adminFetch('/api/admin/settings', { method: 'PUT' });
		expect(releasePause.active).toBe(true);
		expect(toast.items).toHaveLength(0);
	});
});
