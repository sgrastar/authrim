// @vitest-environment jsdom
import { render, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const startRegistration = vi.hoisted(() => vi.fn());
vi.mock('@simplewebauthn/browser', () => ({ startRegistration }));

import Page from './PageHarness.test-harness.svelte';

const TOKEN = 'k'.repeat(43);
const ENROL = '/api/v1/auth/passkey-enrolment';

type Answer = { status: number; body: unknown };

function stubServer(handlers: Record<string, Answer[]>, events: string[]) {
	const fetcher = vi.fn(async (input: RequestInfo | URL) => {
		const path = String(input).replace(`${ENROL}/`, '');
		events.push(`fetch:${path}`);
		const queue = handlers[path] ?? [];
		const answer = queue.length > 1 ? queue.shift()! : queue[0];
		return new Response(JSON.stringify(answer.body), { status: answer.status });
	});
	vi.stubGlobal('fetch', fetcher);
	return fetcher;
}

beforeEach(() => {
	vi.stubGlobal(
		'matchMedia',
		vi.fn(() => ({
			matches: false,
			addEventListener: () => {},
			removeEventListener: () => {},
			addListener: () => {},
			removeListener: () => {}
		}))
	);
	Object.defineProperty(window, 'PublicKeyCredential', { value: class {}, configurable: true });
	Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
	window.history.replaceState(null, '', `/enroll/passkey#u=user-1&t=${TOKEN}`);
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	startRegistration.mockReset();
});

describe('the passkey enrolment page', () => {
	it('cleans the address before the first request is sent', async () => {
		const events: string[] = [];
		const replace = window.history.replaceState.bind(window.history);
		vi.spyOn(window.history, 'replaceState').mockImplementation((...args) => {
			events.push('replaceState');
			replace(...args);
		});
		stubServer({ status: [{ status: 200, body: { status: 'issued' } }] }, events);

		const view = render(Page);
		await waitFor(() => view.getByRole('button', { name: 'Register a passkey' }));

		expect(events[0]).toBe('replaceState');
		expect(events.indexOf('replaceState')).toBeLessThan(events.indexOf('fetch:status'));
		expect(window.location.hash).toBe('');
		expect(window.location.pathname).toBe('/enroll/passkey');
	});

	it('shows the invalid state without a request when the fragment is wrong', async () => {
		window.history.replaceState(null, '', '/enroll/passkey#u=user-1');
		const fetcher = stubServer({}, []);
		const view = render(Page);
		await waitFor(() => view.getByText('This link does not work'));
		expect(fetcher).not.toHaveBeenCalled();
		expect(window.location.hash).toBe('');
	});

	it('maps a used link to its own state', async () => {
		stubServer(
			{ status: [{ status: 410, body: { error: 'enrolment_link_used', error_description: 'x' } }] },
			[]
		);
		const view = render(Page);
		await waitFor(() => view.getByText('This link was already used'));
	});

	it('registers once even when the button is pressed twice, then shows the done state', async () => {
		const events: string[] = [];
		const fetcher = stubServer(
			{
				status: [{ status: 200, body: { status: 'issued' } }],
				options: [{ status: 200, body: { options: { challenge: 'c' }, challengeId: 'ch1' } }],
				verify: [{ status: 201, body: { status: 'ready' } }]
			},
			events
		);
		startRegistration.mockImplementation(async () => ({ id: 'cred' }));
		const view = render(Page);
		const button = await waitFor(() => view.getByRole('button', { name: 'Register a passkey' }));
		await Promise.all([userEvent.click(button), userEvent.click(button)]);

		await waitFor(() => view.getByText('Your passkey is ready'));
		expect(startRegistration).toHaveBeenCalledTimes(1);
		expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/options'))).toHaveLength(1);
		expect(view.getByRole('link', { name: 'Go to sign in' }).getAttribute('href')).toBe('/login');
	});

	it('offers a retry when the person dismisses the browser prompt', async () => {
		stubServer(
			{
				status: [{ status: 200, body: { status: 'issued' } }],
				options: [{ status: 200, body: { options: { challenge: 'c' }, challengeId: 'ch1' } }]
			},
			[]
		);
		startRegistration.mockRejectedValue(Object.assign(new Error('x'), { name: 'NotAllowedError' }));
		const view = render(Page);
		await userEvent.click(
			await waitFor(() => view.getByRole('button', { name: 'Register a passkey' }))
		);
		await waitFor(() => view.getByText('The passkey was not created'));
		expect(view.getByRole('button', { name: 'Try again' })).toBeTruthy();
	});

	it('waits while sign-in is not available yet and finishes when it is', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			stubServer(
				{
					status: [
						{ status: 200, body: { status: 'pending' } },
						{ status: 200, body: { status: 'ready' } }
					]
				},
				[]
			);
			const view = render(Page);
			await waitFor(() => view.getByText('Almost done'));
			await vi.advanceTimersByTimeAsync(2_100);
			await waitFor(() => view.getByText('Your passkey is ready'));
		} finally {
			vi.useRealTimers();
		}
	});

	it('shows the unsupported state when the browser has no passkey support', async () => {
		Object.defineProperty(window, 'PublicKeyCredential', { value: undefined, configurable: true });
		stubServer({ status: [{ status: 200, body: { status: 'issued' } }] }, []);
		const view = render(Page);
		await userEvent.click(
			await waitFor(() => view.getByRole('button', { name: 'Register a passkey' }))
		);
		await waitFor(() => view.getByText('This browser cannot create passkeys'));
		expect(startRegistration).not.toHaveBeenCalled();
	});
});
