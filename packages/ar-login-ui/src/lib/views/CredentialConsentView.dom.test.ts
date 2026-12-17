// @vitest-environment jsdom
import { render } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '$i18n/i18n-svelte';
import type { Locales } from '$i18n/i18n-types';
import { credentialConsent, credentialConsentPartial, credentialRefusal } from './consent-fixtures';
import CredentialConsentView from './CredentialConsentView.svelte';

function mount(
	consentData = credentialConsent,
	locale: Locales = 'en',
	handlers: { onAllow?: () => void; onDeny?: () => void } = {}
) {
	setLocale(locale);
	return render(CredentialConsentView, { props: { consentData, ...handlers } });
}

describe('the identity credential consent view (real DOM)', () => {
	beforeEach(() => setLocale('en'));

	it('shows the wallet, the issuer and every claim with its value', () => {
		const { getByTestId, container } = mount();
		expect(getByTestId('credential-wallet').textContent).toBe('Keyring');
		expect(getByTestId('credential-issuer').textContent).toBe('id.example.com');
		const rows = [...container.querySelectorAll('[data-claim]')] as HTMLElement[];
		expect(rows.map((row) => row.dataset.claim)).toEqual([
			'given_name',
			'family_name',
			'email',
			'birthdate'
		]);
		expect(rows.map((row) => row.textContent?.replace(/\s+/gu, ' ').trim())).toEqual([
			'Given name Ada',
			'Family name Lovelace',
			'Email address ada@example.com',
			'Date of birth 1815-12-10'
		]);
	});

	it('says plainly which claims are not included', () => {
		const { container } = mount(credentialConsentPartial);
		const email = container.querySelector('[data-claim="email"]') as HTMLElement;
		const birthdate = container.querySelector('[data-claim="birthdate"]') as HTMLElement;
		expect(email.dataset.included).toBe('false');
		expect(email.textContent).toContain('only a verified email address');
		expect(birthdate.textContent).toContain('Not included');
		expect(container.querySelector('[data-claim="given_name"]')?.textContent).toContain('Ada');
	});

	it('draws a value as text, never as markup', () => {
		const data = structuredClone(credentialConsent);
		data.credential_consent!.claims[0] = {
			name: 'given_name',
			value: '<img src=x onerror=alert(1)>',
			included: true
		};
		const { container } = mount(data);
		expect(container.querySelector('img')).toBeNull();
		expect(container.querySelector('[data-claim="given_name"]')?.textContent).toContain(
			'<img src=x onerror=alert(1)>'
		);
	});

	it('reports allow and deny', async () => {
		const onAllow = vi.fn();
		const onDeny = vi.fn();
		const { getByRole } = mount(credentialConsent, 'en', { onAllow, onDeny });
		await userEvent.click(getByRole('button', { name: 'Issue credential' }));
		await userEvent.click(getByRole('button', { name: 'Cancel' }));
		expect(onAllow).toHaveBeenCalledOnce();
		expect(onDeny).toHaveBeenCalledOnce();
	});

	it.each(['no_claims', 'not_eligible', 'claims_changed', 'unavailable'] as const)(
		'a %s refusal offers one way back and nothing to approve',
		async (reason) => {
			const onAllow = vi.fn();
			const onDeny = vi.fn();
			const { getByRole, getByTestId, queryByTestId, queryByRole } = mount(
				credentialRefusal(reason),
				'en',
				{ onAllow, onDeny }
			);
			expect(getByTestId('credential-refusal').textContent?.length).toBeGreaterThan(10);
			expect(queryByTestId('credential-claims')).toBeNull();
			expect(queryByRole('button', { name: 'Issue credential' })).toBeNull();
			await userEvent.click(getByRole('button', { name: 'Back to the wallet' }));
			expect(onDeny).toHaveBeenCalledOnce();
			expect(onAllow).not.toHaveBeenCalled();
		}
	);

	it.each(['ja', 'de', 'ar'] as const)('is written in %s', (locale) => {
		const english = mount(credentialConsent, 'en');
		const englishText = english.getByTestId('credential-claims').textContent;
		english.unmount();
		const { getByTestId, getAllByRole } = mount(credentialConsent, locale);
		expect(getByTestId('credential-claims').textContent).not.toBe(englishText);
		expect(getAllByRole('button').length).toBeGreaterThanOrEqual(2);
	});

	it('has no switch-account control (the challenge is bound to the session)', () => {
		const { container, queryByText } = mount();
		expect(queryByText(/not you/iu)).toBeNull();
		expect(container.querySelectorAll('button')).toHaveLength(2);
	});

	it('shows an error beside the buttons, and disables approval when blocked', async () => {
		setLocale('en');
		const { getByTestId, getByRole } = render(CredentialConsentView, {
			props: { consentData: credentialConsent, error: 'Start again from the app.', blocked: true }
		});
		expect(getByTestId('credential-error').textContent).toBe('Start again from the app.');
		expect((getByRole('button', { name: 'Issue credential' }) as HTMLButtonElement).disabled).toBe(
			true
		);
	});

	it('does not word the validity as an account page', () => {
		const { container } = mount();
		expect(container.textContent).not.toMatch(/account page/iu);
		expect(container.textContent).toContain('administrator');
	});
});
