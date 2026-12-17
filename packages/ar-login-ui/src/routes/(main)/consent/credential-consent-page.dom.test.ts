// @vitest-environment jsdom
/**
 * The consent page for an identity credential (SPA): it sends the presentation key with the
 * approval, shows a failed answer, keeps a temporary failure retryable, ends the screen when the
 * challenge or session is gone, and reloads the screen when the details changed.
 */
import { render, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '$i18n/i18n-svelte';
import { credentialConsent } from '#lib/views/consent-fixtures.js';

const api = vi.hoisted(() => ({ getData: vi.fn(), submit: vi.fn() }));
vi.mock('$app/state', () => ({
	page: {
		url: new URL('https://login.example.com/consent?challenge_id=challenge-credential-1'),
		state: {}
	}
}));
vi.mock('$app/navigation', () => ({ replaceState: vi.fn(async () => undefined) }));
vi.mock('#lib/stores/login-ui-context.js', () => ({
	useLoginUIStores: () => ({ brandingStore: { brandName: 'Authrim' } })
}));
vi.mock('#lib/components/AuthPageShell.svelte', async () => ({
	default: (await import('#lib/testing/PassThroughShell.svelte')).default
}));
vi.mock('#lib/api/client.js', () => ({
	API_BASE_URL: 'https://op.example.com',
	consentAPI: api
}));

import Page from './+page.svelte';

beforeEach(() => {
	vi.clearAllMocks();
	setLocale('en');
	api.getData.mockResolvedValue({ data: structuredClone(credentialConsent) });
});

describe('the identity credential consent page', () => {
	it('sends the presentation key of the screen with the approval', async () => {
		api.submit.mockResolvedValue({
			error: { error: 'temporarily_unavailable', error_description: '' }
		});
		const { findByRole } = render(Page);
		await userEvent.click(await findByRole('button', { name: 'Issue credential' }));
		expect(api.submit).toHaveBeenCalledTimes(1);
		expect(api.submit.mock.calls[0]?.[0]).toMatchObject({
			challenge_id: 'challenge-credential-1',
			approved: true,
			credential_presentation_key: 'p'.repeat(64)
		});
	});

	it('shows a temporary failure and lets the user try again', async () => {
		api.submit.mockResolvedValue({
			error: { error: 'temporarily_unavailable', error_description: '' }
		});
		const { findByRole, findByTestId } = render(Page);
		const allow = await findByRole('button', { name: 'Issue credential' });
		await userEvent.click(allow);
		expect((await findByTestId('credential-error')).textContent).toContain('temporarily');
		expect((allow as HTMLButtonElement).disabled).toBe(false);
	});

	it('ends the screen when the challenge or session is gone', async () => {
		api.submit.mockResolvedValue({ error: { error: 'invalid_request', error_description: '' } });
		const { findByRole, findByTestId } = render(Page);
		const allow = await findByRole('button', { name: 'Issue credential' });
		await userEvent.click(allow);
		expect((await findByTestId('credential-error')).textContent).toContain('Start again');
		await waitFor(() => expect((allow as HTMLButtonElement).disabled).toBe(true));
	});

	it('reads the screen again, with the new values, when the details changed', async () => {
		api.submit.mockResolvedValue({
			error: {
				error: 'document_changed',
				error_description: '',
				error_details: { refresh_consent: true }
			}
		});
		const { findByRole, queryByTestId } = render(Page);
		await userEvent.click(await findByRole('button', { name: 'Issue credential' }));
		await waitFor(() => expect(api.getData).toHaveBeenCalledTimes(2));
		expect(queryByTestId('credential-error')).toBeNull();
	});

	it('does not offer to switch account', async () => {
		const { findByRole, queryByText } = render(Page);
		await findByRole('button', { name: 'Issue credential' });
		expect(queryByText(/not you|switch account/iu)).toBeNull();
	});
});
